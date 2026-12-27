import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LatticeDb } from '../db/lattice-db.js';
import { ComputeAllocationManager } from './manager.js';
import {
  createEnvGcpAccessTokenProvider,
  createGcpHttpsTransport,
  createGcpLoopbackSshJobChannel,
  deriveGcpBindingId,
  deriveGcpRequestIdUuid,
  deriveGcpInstanceName,
  GCP_VALIDATION_MACHINE_TIERS,
  GcpComputeProvider,
  sanitizeGcpLabelValue,
  type GcpHttpRequest,
  type GcpHttpTransport,
  type GcpScopedChannelRequest,
} from './providers/gcp-provider.js';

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

describe('Batch C Candidate 1 r3 — C2R-2 (GCP Custody, Async Ops, Tier Pricing, Cancel/Error Truthfulness) & GCP C2R-3 (First-Party Transport & Scoped Channel)', () => {
  let tmpDir: string;
  let db: LatticeDb;
  let nowMs: number;
  let manager: ComputeAllocationManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c2r2-gcp-'));
    nowMs = Date.parse('2026-12-09T12:00:00.000Z');
    db = LatticeDb.open(tmpDir, { now: () => new Date(nowMs) });
    manager = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      vaultPath: path.join(tmpDir, 'owner-vault'),
      dataDir: path.join(tmpDir, 'app-data'),
      budgetMeterIntervalMs: 0,
      jobCancelTimeoutMs: 500,
      providerLookupTimeoutMs: 1_000,
    });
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

  it('inspects payload.error on immediate and polled DONE responses and polls PENDING/RUNNING boundedly across insert, stop, and delete', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ops = new Map<string, Array<{ status: string; targetId?: string; error?: { errors: Array<{ code: string; message: string }> } }>>();
    const vms = new Map<string, { id: string; name: string; zone: string; labels: Record<string, string>; status: string; machineType: string; creationTimestamp: string }>();

    let insertMode: 'immediate-error' | 'polled-error' | 'polled-success-staging' | 'polled-success-running' = 'immediate-error';
    let stopMode: 'immediate-error' | 'polled-error' | 'polled-success' = 'immediate-error';
    let deleteMode: 'immediate-error' | 'polled-error' | 'never-done' | 'polled-success' = 'immediate-error';
    const inserts = new Map<string, Record<string, unknown>>();
    let insertFault: 'immediate' | 'poll' | undefined;
    let deleteStillVisible: 'immediate' | 'poll' | undefined;
    let opCounter = 0;

    const transport: GcpHttpTransport = async (req) => {
      const url = new URL(req.url);
      const pathname = url.pathname;

      if (req.method === 'POST' && pathname.endsWith('/instances')) {
        const body = JSON.parse(req.body ?? '{}') as { name: string; labels: Record<string, string>; machineType: string };
        opCounter += 1;
        const opName = `op-ins-${opCounter}`;
        const insert = { operationType: 'insert', targetLink: req.url.split('?')[0] + '/' + body.name, clientOperationId: url.searchParams.get('requestId') };
        inserts.set(opName, insert);
        if (insertMode === 'immediate-error') {
          return {
            status: 200,
            bodyText: JSON.stringify({
              name: opName, ...insert,
              status: 'DONE',
              error: { errors: [{ code: 'QUOTA_EXCEEDED', message: 'Immediate quota error' }] },
            }),
          };
        }
        if (insertMode === 'polled-error') {
          ops.set(opName, [
            { status: 'RUNNING' },
            { status: 'DONE', error: { errors: [{ code: 'ZONE_RESOURCE_POOL_EXHAUSTED', message: 'Polled insert failure' }] } },
          ]);
          return { status: 200, bodyText: JSON.stringify({ name: opName, ...insert, status: 'PENDING' }) };
        }
        const vmNumericId = String(710000000000 + opCounter);
        vms.set(body.name, {
          id: vmNumericId,
          name: body.name,
          zone: 'https://www.googleapis.com/compute/v1/projects/lattice-val-01/zones/us-central1-a',
          labels: body.labels,
          status: insertMode === 'polled-success-staging' ? 'STAGING' : 'RUNNING',
          machineType: body.machineType,
          creationTimestamp: new Date(nowMs).toISOString(),
        });
        ops.set(opName, [{ status: 'RUNNING', targetId: vmNumericId }, { status: 'DONE', targetId: vmNumericId }]);
        if (insertFault === 'immediate') {
          return { status: 200, bodyText: JSON.stringify({ name: opName, ...insert, clientOperationId: undefined, status: 'DONE', targetId: vmNumericId }) };
        }
        return { status: 200, bodyText: JSON.stringify({ name: opName, ...insert, status: 'PENDING', targetId: vmNumericId }) };
      }

      if (req.method === 'GET' && pathname.includes('/operations/')) {
        const opName = pathname.split('/operations/')[1]!;
        const queue = ops.get(opName);
        const next = queue && queue.length > 1 ? queue.shift()! : queue?.[0] ?? { status: 'RUNNING' };
        return { status: 200, bodyText: JSON.stringify({ name: opName, ...inserts.get(opName), ...next, ...(insertFault === 'poll' && next.status === 'DONE' ? { targetLink: undefined } : {}) }) };
      }

      if (req.method === 'GET' && pathname.includes('/instances/')) {
        const name = pathname.split('/instances/')[1]!;
        const vm = vms.get(name);
        if (!vm) return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
        return { status: 200, bodyText: JSON.stringify(vm) };
      }

      if (req.method === 'POST' && pathname.endsWith('/stop')) {
        opCounter += 1;
        const opName = `op-stop-${opCounter}`;
        if (stopMode === 'immediate-error') {
          return {
            status: 200,
            bodyText: JSON.stringify({
              name: opName,
              status: 'DONE',
              error: { errors: [{ code: 'INTERNAL_ERROR', message: 'Immediate stop failed' }] },
            }),
          };
        }
        if (stopMode === 'polled-error') {
          ops.set(opName, [
            { status: 'RUNNING' },
            { status: 'DONE', error: { errors: [{ code: 'STOP_FAILED', message: 'Polled stop failed' }] } },
          ]);
          return { status: 200, bodyText: JSON.stringify({ name: opName, status: 'PENDING' }) };
        }
        const name = pathname.split('/instances/')[1]!.replace(/\/stop$/, '');
        const vm = vms.get(name);
        if (vm) vm.status = 'TERMINATED';
        ops.set(opName, [{ status: 'RUNNING' }, { status: 'DONE' }]);
        return { status: 200, bodyText: JSON.stringify({ name: opName, status: 'PENDING' }) };
      }

      if (req.method === 'DELETE' && pathname.includes('/instances/')) {
        const name = pathname.split('/instances/')[1]!;
        opCounter += 1;
        const opName = `op-del-${opCounter}`;
        if (deleteMode === 'immediate-error') {
          return {
            status: 200,
            bodyText: JSON.stringify({
              name: opName,
              status: 'DONE',
              error: { errors: [{ code: 'DELETE_DENIED', message: 'Immediate delete failed' }] },
            }),
          };
        }
        if (deleteMode === 'polled-error') {
          ops.set(opName, [
            { status: 'RUNNING' },
            { status: 'DONE', error: { errors: [{ code: 'RESOURCE_IN_USE', message: 'Polled delete failed' }] } },
          ]);
          return { status: 200, bodyText: JSON.stringify({ name: opName, status: 'PENDING' }) };
        }
        if (deleteMode === 'never-done') {
          ops.set(opName, [{ status: 'RUNNING' }]);
          return { status: 200, bodyText: JSON.stringify({ name: opName, status: 'PENDING' }) };
        }
        if (deleteStillVisible === 'immediate') return { status: 200, bodyText: JSON.stringify({ name: opName, status: 'DONE' }) };
        if (!deleteStillVisible) vms.delete(name);
        ops.set(opName, [{ status: 'RUNNING' }, { status: 'DONE' }]);
        return { status: 200, bodyText: JSON.stringify({ name: opName, status: 'PENDING' }) };
      }

      return { status: 404, bodyText: '{}' };
    };

    const gcp = new GcpComputeProvider({
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport,
      acknowledgeNoGcpHardDollarCap: true,
      operationPollIntervalMs: 0,
      operationPollMaxAttempts: 3,
      now: () => new Date(nowMs),
    });

    // Insert: immediate DONE + error -> fails closed
    await expect(
      gcp.provision('alloc_ins_imm_err', {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toThrow(/QUOTA_EXCEEDED/);

    // Insert: PENDING -> RUNNING -> polled DONE + error -> fails closed
    insertMode = 'polled-error';
    await expect(
      gcp.provision('alloc_ins_poll_err', {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toThrow(/ZONE_RESOURCE_POOL_EXHAUSTED/);

    // Insert: polled DONE without error, but GET /instances/{name} shows STAGING (not RUNNING) -> fails closed
    insertMode = 'polled-success-staging';
    await expect(
      gcp.provision('alloc_ins_staging', {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toThrow(/not RUNNING/i);

    // Insert: PENDING -> RUNNING -> DONE + GET verified owned & RUNNING -> succeeds
    insertMode = 'polled-success-running';
    for (const mode of ['immediate', 'poll'] as const) {
      insertFault = mode;
      const id = 'alloc_no_proof_' + mode;
      await expect(gcp.provision(id, { driverId: 'gcp-compute', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 })).rejects.toThrow(/insert.*(identity|requested operation)/i);
      expect(gcp.getRecordedInstanceIdentity('projects/lattice-val-01/zones/us-central1-a/instances/' + deriveGcpInstanceName(id))).toBeUndefined();
    }
    insertFault = undefined;
    const prov = await gcp.provision('alloc_ins_ok', {
      driverId: 'gcp-compute',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
    });
    expect(prov.externalInstanceRef).toContain(deriveGcpInstanceName('alloc_ins_ok'));

    // Stop: immediate DONE + error -> cancelled: false, allocationReusable: false
    stopMode = 'immediate-error';
    expect(await gcp.cancelJob(prov.externalInstanceRef, 'op_stop_1')).toMatchObject({
      cancelled: false,
      allocationReusable: false,
    });

    // Stop: polled DONE + error -> cancelled: false, allocationReusable: false
    stopMode = 'polled-error';
    expect(await gcp.cancelJob(prov.externalInstanceRef, 'op_stop_2')).toMatchObject({
      cancelled: false,
      allocationReusable: false,
    });

    // Stop: polled DONE without error -> cancelled: true, allocationReusable: false (instances.stop clears maxRunDuration!)
    stopMode = 'polled-success';
    expect(await gcp.cancelJob(prov.externalInstanceRef, 'op_stop_3')).toMatchObject({
      cancelled: true,
      allocationReusable: false,
    });

    // Delete: immediate DONE + error while VM still exists -> cleanup_uncertain
    deleteMode = 'immediate-error';
    expect((await gcp.destroy(prov.externalInstanceRef)).outcome).toBe('cleanup_uncertain');

    // Delete: polled DONE + error while VM still exists -> cleanup_uncertain
    deleteMode = 'polled-error';
    expect((await gcp.destroy(prov.externalInstanceRef)).outcome).toBe('cleanup_uncertain');

    // Delete: stays RUNNING past max poll attempts while VM still exists -> cleanup_uncertain
    deleteMode = 'never-done';
    expect((await gcp.destroy(prov.externalInstanceRef)).outcome).toBe('cleanup_uncertain');

    // DONE without absence must keep custody even when the operation never reported an error.
    for (const mode of ['immediate', 'poll'] as const) {
      deleteStillVisible = mode;
      deleteMode = 'polled-success';
      expect((await gcp.destroy(prov.externalInstanceRef)).outcome).toBe('cleanup_uncertain');
      expect(gcp.getRecordedInstanceIdentity(prov.externalInstanceRef)?.instanceId).toBeDefined();
    }
    deleteStillVisible = undefined;

    // Delete: PENDING -> RUNNING -> DONE with zero error -> destroyed
    deleteMode = 'polled-success';
    expect((await gcp.destroy(prov.externalInstanceRef)).outcome).toBe('destroyed');
    expect(vms.has(deriveGcpInstanceName('alloc_ins_ok'))).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses 409 conflicts for missing/unowned/non-RUNNING instances and rejects cross-project/cross-zone refs before any API request', async () => {
    const requests: GcpHttpRequest[] = [];
    let originalInsert = false;
    let conflictInstance: { status: number; body: Record<string, unknown> } = {
      status: 404,
      body: { error: { code: 404 } },
    };

    const gcp = new GcpComputeProvider({
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport: async (req) => {
        requests.push(req);
        const url = new URL(req.url);
        if (req.method === 'POST' && url.pathname.endsWith('/instances')) {
          return { status: 409, bodyText: JSON.stringify({ error: { code: 409, message: 'Already exists' } }) };
        }
        if (req.method === 'GET' && url.pathname.includes('/instances/')) {
          return { status: conflictInstance.status, bodyText: JSON.stringify(conflictInstance.body) };
        }
        if (req.method === 'GET' && url.pathname.endsWith('/operations')) {
          return { status: 200, bodyText: JSON.stringify({ items: originalInsert ? [{
            name: 'op-original', operationType: 'insert', status: 'DONE', targetId: conflictInstance.body.id,
            clientOperationId: deriveGcpRequestIdUuid('gcp-provision:lattice-val-01:us-central1-a:' + allocId),
            targetLink: 'projects/lattice-val-01/zones/us-central1-a/instances/' + vmName,
          }] : [] }) };
        }
        if (req.method === 'GET' && url.pathname.endsWith('/instances')) {
          return { status: 200, bodyText: JSON.stringify({ items: [conflictInstance.body] }) };
        }
        return { status: 404, bodyText: '{}' };
      },
      jobExecutor: async () => ({ exitCode: 0, summary: 'ok' }),
      artifactCollector: async () => [],
      acknowledgeNoGcpHardDollarCap: true,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });

    const allocId = 'alloc_409_check';
    const vmName = deriveGcpInstanceName(allocId);
    const labelVal = sanitizeGcpLabelValue(allocId);
    const expectedBindingId = deriveGcpBindingId('lattice-val-01', 'us-central1-a', allocId);

    // 1. 409 + GET 404 -> MUST fail closed (never blindly return expectedRef)
    await expect(
      gcp.provision(allocId, { driverId: 'gcp-compute', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 }),
    ).rejects.toThrow(/409/);

    // 2. 409 + unrelated VM missing lattice-managed-by / mismatched label -> MUST fail closed
    conflictInstance = {
      status: 200,
      body: {
        id: '710000000401',
        name: vmName,
        status: 'RUNNING',
        labels: { 'lattice-allocation-id': 'other-alloc', 'lattice-managed-by': 'someone-else' },
      },
    };
    await expect(
      gcp.provision(allocId, { driverId: 'gcp-compute', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 }),
    ).rejects.toThrow(/ownership/i);

    // 3. 409 + owned VM in TERMINATED state (not RUNNING) -> MUST fail closed
    conflictInstance = {
      status: 200,
      body: {
        id: '710000000402',
        name: vmName,
        status: 'TERMINATED',
        labels: {
          'lattice-allocation-id': labelVal,
          'lattice-managed-by': 'lattice-aspect',
          'aos-binding-id': expectedBindingId,
        },
      },
    };
    await expect(
      gcp.provision(allocId, { driverId: 'gcp-compute', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 }),
    ).rejects.toThrow(/not RUNNING/i);

    // 4. 409 + owned VM with exact labels, expected binding, numeric id AND status RUNNING -> accepted idempotently
    conflictInstance = {
      status: 200,
      body: {
        id: '710000000409',
        name: vmName,
        status: 'RUNNING',
        labels: {
          'lattice-allocation-id': labelVal,
          'lattice-managed-by': 'lattice-aspect',
          'aos-binding-id': expectedBindingId,
        },
      },
    };
    await expect(gcp.provision(allocId, { driverId: 'gcp-compute', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 })).rejects.toThrow(/original insert/);
    originalInsert = true;
    const ok = await gcp.provision(allocId, { driverId: 'gcp-compute', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 });
    expect(ok.externalInstanceRef).toBe(`projects/lattice-val-01/zones/us-central1-a/instances/${vmName}`);

    // 5. Cross-project and cross-zone refs MUST be rejected BEFORE making ANY API request
    const countBefore = requests.length;
    const wrongProjectRef = `projects/other-project-99/zones/us-central1-a/instances/${vmName}`;
    const wrongZoneRef = `projects/lattice-val-01/zones/europe-west1-b/instances/${vmName}`;
    const bundle = { operationId: 'op_cross_ref', command: 'echo', args: ['hi'], files: [], timeoutSeconds: 10 };

    for (const badRef of [wrongProjectRef, wrongZoneRef]) {
      await expect(gcp.submitJob(badRef, bundle)).rejects.toMatchObject({ code: 'INVALID_INPUT', noRuntimeEffects: true });
      await expect(gcp.cancelJob(badRef, 'op_cross_ref')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      await expect(gcp.collectArtifacts(badRef, 'op_cross_ref')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      await expect(gcp.meterUsage(badRef)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      await expect(gcp.destroy(badRef)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(requests.length).toBe(countBefore);
  });

  it('follows nextPageToken on paginated label search and keeps delayed/lost-response creates in cleanup_uncertain across restart until confirmed', async () => {
    const allocId = 'alloc_delayed_create';
    const vmName = deriveGcpInstanceName(allocId);
    const labelVal = sanitizeGcpLabelValue(allocId);
    const expectedBindingId = deriveGcpBindingId('lattice-val-01', 'us-central1-a', allocId);
    const delayedVmNumericId = '710000000020';
    const targetLink = `https://www.googleapis.com/compute/v1/projects/lattice-val-01/zones/us-central1-a/instances/${vmName}`;

    // Part 1: Paginated label search skips unowned items on page 1 and finds owned VM on page 2
    const pageTransport: GcpHttpTransport = async (req) => {
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname.endsWith('/instances')) {
        const pageToken = url.searchParams.get('pageToken');
        if (!pageToken) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              items: [
                { id: '710000000001', name: 'foreign-vm-1', status: 'RUNNING', labels: { 'lattice-allocation-id': labelVal } },
                { id: '710000000002', name: vmName, status: 'RUNNING', labels: { 'lattice-allocation-id': labelVal, 'lattice-managed-by': 'untrusted' } },
              ],
              nextPageToken: 'tok-page-2',
            }),
          };
        }
        return {
          status: 200,
          bodyText: JSON.stringify({
            items: [
              {
                id: '710000000010',
                name: vmName,
                status: 'RUNNING',
                labels: {
                  'lattice-allocation-id': labelVal,
                  'lattice-managed-by': 'lattice-aspect',
                  'aos-binding-id': expectedBindingId,
                },
              },
            ],
          }),
        };
      }
      return { status: 404, bodyText: '{}' };
    };

    const gcpPaged = new GcpComputeProvider({
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport: pageTransport,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    const pagedRes = await gcpPaged.findAllocationById(allocId);
    expect(pagedRes).toMatchObject({
      found: true,
      externalInstanceRef: `projects/lattice-val-01/zones/us-central1-a/instances/${vmName}`,
      state: 'RUNNING',
      conclusiveAbsent: false,
      pendingCreate: false,
    });

    // Part 2: Delayed create + lost response + restart + not-yet-visible resource -> stays cleanup_uncertain!
    let insertAccepted = false;
    let delayedVmVisible = false;
    let vmDeleted = false;

    const delayedTransport: GcpHttpTransport = async (req) => {
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname.endsWith('/instances')) {
        // Server accepted the create (queued zone insert op), then connection dropped before response arrived!
        insertAccepted = true;
        throw new Error('ECONNRESET: connection dropped after server accepted insert');
      }
      if (req.method === 'GET' && url.pathname.endsWith('/instances')) {
        if (delayedVmVisible && !vmDeleted) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              items: [
                {
                  id: delayedVmNumericId,
                  name: vmName,
                  status: 'RUNNING',
                  labels: {
                    'lattice-allocation-id': labelVal,
                    'lattice-managed-by': 'lattice-aspect',
                    'aos-binding-id': expectedBindingId,
                  },
                },
              ],
            }),
          };
        }
        return { status: 200, bodyText: JSON.stringify({ items: [] }) };
      }
      if (req.method === 'GET' && url.pathname.endsWith('/operations')) {
        if (insertAccepted && !delayedVmVisible && !vmDeleted) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              items: [
                {
                  name: 'op-delayed-insert-1',
                  clientOperationId: deriveGcpRequestIdUuid('gcp-provision:lattice-val-01:us-central1-a:' + allocId),
                  operationType: 'insert',
                  status: 'RUNNING',
                  targetLink,
                  targetId: delayedVmNumericId,
                },
              ],
            }),
          };
        }
        if (insertAccepted && delayedVmVisible && !vmDeleted) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              items: [
                {
                  name: 'op-delayed-insert-1',
                  clientOperationId: deriveGcpRequestIdUuid('gcp-provision:lattice-val-01:us-central1-a:' + allocId),
                  operationType: 'insert',
                  status: 'DONE',
                  targetLink,
                  targetId: delayedVmNumericId,
                },
              ],
            }),
          };
        }
        return { status: 200, bodyText: JSON.stringify({ items: [] }) };
      }
      if (req.method === 'GET' && url.pathname.endsWith(`/instances/${vmName}`)) {
        if (delayedVmVisible && !vmDeleted) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              id: delayedVmNumericId,
              name: vmName,
              status: 'RUNNING',
              labels: {
                'lattice-allocation-id': labelVal,
                'lattice-managed-by': 'lattice-aspect',
                'aos-binding-id': expectedBindingId,
              },
            }),
          };
        }
        return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
      }
      if (req.method === 'DELETE' && url.pathname.endsWith(`/instances/${vmName}`)) {
        vmDeleted = true;
        return { status: 200, bodyText: JSON.stringify({ name: 'op-del-delayed', status: 'DONE' }) };
      }
      return { status: 404, bodyText: '{}' };
    };

    const gcpBeforeRestart = new GcpComputeProvider({
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport: delayedTransport,
      acknowledgeNoGcpHardDollarCap: true,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(gcpBeforeRestart);

    await expect(
      previewAndProvision(
        manager,
        {
          driverId: 'gcp-compute',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 300,
          budgetCapUsd: 0.5,
        },
        { allocationId: allocId },
      ),
    ).rejects.toMatchObject({ code: 'PROVISION_FAILED' });

    expect(manager.getAllocation(allocId)?.state).toBe('cleanup_uncertain');
    expect(manager.getAllocation(allocId)?.externalInstanceRef).toBeUndefined();
    manager.dispose();

    // Simulate process restart with fresh manager + fresh GcpComputeProvider (empty in-memory maps!)
    const restartedMgr = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      budgetMeterIntervalMs: 0,
    });
    const gcpAfterRestart = new GcpComputeProvider({
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport: delayedTransport,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    await restartedMgr.registerProvider(gcpAfterRestart);

    // While insert op is STILL RUNNING and VM not yet visible, lookup MUST return pendingCreate: true, conclusiveAbsent: false
    const pendingLookup = await gcpAfterRestart.findAllocationById(allocId);
    expect(pendingLookup).toEqual({
      found: false,
      pendingCreate: true,
      conclusiveAbsent: false,
    });

    // Retry cleanup while delayed create is pending -> MUST retain cleanup_uncertain (NEVER mark cleaned!)
    const stillUncertain = await restartedMgr.retryUncertainCleanup(allocId);
    expect(stillUncertain.state).toBe('cleanup_uncertain');

    // Now the delayed VM finishes materializing -> retryUncertainCleanup discovers, persists ref, deletes, and cleans!
    delayedVmVisible = true;
    const cleaned = await restartedMgr.retryUncertainCleanup(allocId);
    expect(cleaned.state).toBe('cleaned');
    expect(cleaned.externalInstanceRef).toBe(`projects/lattice-val-01/zones/us-central1-a/instances/${vmName}`);
    expect(vmDeleted).toBe(true);
    restartedMgr.dispose();
  });

  it('escalates whole-VM stop and unconfirmed scoped cancel to destroyAllocation (never ready), allows ready ONLY on confirmed scoped exit + RUNNING, and blocks second job after uncertain non-timeout error', async () => {
    vi.useFakeTimers();

    const vms = new Map<string, { id: string; name: string; labels: Record<string, string>; status: string; creationTimestamp: string }>();
    let vmSeq = 100000;
    const transport: GcpHttpTransport = async (req) => {
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname.endsWith('/instances')) {
        const body = JSON.parse(req.body ?? '{}') as { name: string; labels: Record<string, string> };
        vmSeq += 1;
        const id = String(vmSeq);
        vms.set(body.name, {
          id,
          name: body.name,
          labels: body.labels,
          status: 'RUNNING',
          creationTimestamp: new Date(nowMs).toISOString(),
        });
        return { status: 200, bodyText: JSON.stringify({ name: `op-ins-${id}`, operationType: 'insert',
          clientOperationId: new URL(req.url).searchParams.get('requestId'), targetLink: req.url.split('?')[0] + '/' + body.name,
          status: 'DONE', targetId: id }) };
      }
      if (req.method === 'GET' && url.pathname.includes('/instances/')) {
        const name = url.pathname.split('/instances/')[1]!;
        const vm = vms.get(name);
        if (!vm) return { status: 404, bodyText: '{}' };
        return { status: 200, bodyText: JSON.stringify(vm) };
      }
      if (req.method === 'POST' && url.pathname.endsWith('/stop')) {
        const name = url.pathname.split('/instances/')[1]!.replace(/\/stop$/, '');
        const vm = vms.get(name);
        if (vm) vm.status = 'TERMINATED';
        return { status: 200, bodyText: JSON.stringify({ name: 'op-stop', status: 'DONE' }) };
      }
      if (req.method === 'DELETE' && url.pathname.includes('/instances/')) {
        const name = url.pathname.split('/instances/')[1]!;
        vms.delete(name);
        return { status: 200, bodyText: JSON.stringify({ name: 'op-del', status: 'DONE' }) };
      }
      return { status: 404, bodyText: '{}' };
    };

    // 1. Whole-VM stop on timeout (no scoped channel -> allocationReusable: false -> immediate destroy, NEVER ready!)
    const gcpWholeStop = new GcpComputeProvider({
      driverId: 'gcp-whole-stop',
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport,
      acknowledgeNoGcpHardDollarCap: true,
      jobExecutor: async () => new Promise<never>(() => {
        // Hanging job
      }),
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(gcpWholeStop);

    const alloc1 = await previewAndProvision(
      manager,
      { driverId: 'gcp-whole-stop', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 },
      { allocationId: 'alloc_whole_vm_stop' },
    );

    const job1 = manager
      .submitJob(alloc1.id, { operationId: 'op_whole_stop_1', command: 'python3', args: ['hang.py'], files: [], timeoutSeconds: 2 })
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await vi.advanceTimersByTimeAsync(2_100);
    const out1 = await job1;
    expect(out1.ok).toBe(false);
    // Whole-VM stop cleared maxRunDuration -> manager immediately escalated to destroy -> cleaned (0 VMs left!), NOT ready!
    expect(manager.getAllocation(alloc1.id)?.state).toBe('cleaned');
    expect(vms.size).toBe(0);

    // 2. Scoped channel cancel accepted while still running (workloadExited: false) -> falls back to stop + destroy (NEVER ready!)
    let scopedCancelResponse = { cancelled: true, workloadExited: false, allocationReusable: false };
    let scopedJobMode: 'hang' | 'uncertain-error' = 'hang';
    const scopedChannel = createGcpLoopbackSshJobChannel({
      enabled: true,
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      loopbackPort: 49123,
      channelToken: 'ephemeral-channel-tok',
      transport: async (req) => {
        if (req.url.endsWith('/health')) {
          const currentVm = [...vms.values()][0];
          return {
            status: 200,
            bodyText: JSON.stringify({
              ok: true,
              receiverId: 'rcv_c2r2_scoped',
              bindingId: currentVm?.labels['aos-binding-id'] ?? 'bnd-unknown',
              allocationId: currentVm?.labels['lattice-allocation-id'] ?? 'alloc-unknown',
              projectId: 'lattice-val-01',
              zone: 'us-central1-a',
              instanceName: currentVm?.name ?? 'unknown',
              instanceId: currentVm?.id ?? '100001',
              capabilityScope: 'scoped_validation_receiver',
              version: '1.1.0',
            }),
          };
        }
        if (req.url.endsWith('/cancel')) {
          return { status: 200, bodyText: JSON.stringify({ ...scopedCancelResponse, jobBinding: req.headers['x-lattice-job-binding'] }) };
        }
        if (req.url.endsWith('/run')) {
          if (scopedJobMode === 'uncertain-error') {
            return { status: 502, bodyText: 'Bad gateway after remote job accepted' };
          }
          return new Promise<never>(() => {
            // Hanging remote job
          });
        }
        return { status: 404, bodyText: '{}' };
      },
    });

    const gcpScoped = new GcpComputeProvider({
      driverId: 'gcp-scoped',
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport,
      scopedJobChannel: scopedChannel,
      acknowledgeNoGcpHardDollarCap: true,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(gcpScoped);

    const alloc2 = await previewAndProvision(
      manager,
      { driverId: 'gcp-scoped', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 },
      { allocationId: 'alloc_scoped_still_running' },
    );

    const job2 = manager
      .submitJob(alloc2.id, { operationId: 'op_scoped_1', command: 'python3', args: ['run.py'], files: [], timeoutSeconds: 2 })
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await vi.advanceTimersByTimeAsync(2_100);
    await job2;
    // workloadExited was false -> NOT reusable -> destroyed cleanly!
    expect(manager.getAllocation(alloc2.id)?.state).toBe('cleaned');
    expect(vms.size).toBe(0);

    // 3. Scoped channel confirms workloadExited: true AND GET /instances/{name} confirms RUNNING -> returns to ready!
    scopedCancelResponse = { cancelled: true, workloadExited: true, allocationReusable: true };
    const alloc3 = await previewAndProvision(
      manager,
      { driverId: 'gcp-scoped', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 },
      { allocationId: 'alloc_scoped_reusable' },
    );

    const job3 = manager
      .submitJob(alloc3.id, { operationId: 'op_scoped_2', command: 'python3', args: ['run.py'], files: [], timeoutSeconds: 2 })
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await vi.advanceTimersByTimeAsync(2_100);
    await job3;
    expect(manager.getAllocation(alloc3.id)?.state).toBe('ready');

    // 4. Non-timeout accepted/unknown dispatch error -> outbox 'uncertain', NEVER marked 'ready', blocks second job until destroyed!
    vi.useRealTimers();
    scopedJobMode = 'uncertain-error';
    await expect(
      manager.submitJob(alloc3.id, {
        operationId: 'op_uncertain_dispatch',
        command: 'python3',
        args: ['train.py'],
        files: [],
        timeoutSeconds: 30,
      }),
    ).rejects.toMatchObject({ code: 'JOB_FAILED' });

    expect(manager.getAllocation(alloc3.id)?.state).toBe('running');
    const outboxRow = db.rawDb
      .prepare('SELECT state FROM outbox WHERE operation_id = ?')
      .get('op_uncertain_dispatch') as { state: string } | undefined;
    expect(outboxRow?.state).toBe('uncertain');

    // Second job MUST be blocked while uncertain!
    await expect(
      manager.submitJob(alloc3.id, {
        operationId: 'op_second_blocked',
        command: 'python3',
        args: ['second.py'],
        files: [],
        timeoutSeconds: 30,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });

    // Owner Stop cleanly destroys the blocked allocation
    const destroyed = await manager.stopAllocation(alloc3.id, 'Owner teardown after uncertain dispatch');
    expect(destroyed.state).toBe('cleaned');
    expect(vms.size).toBe(0);

    // 5. Proven pre-submit refusal (disabled scoped channel -> noRuntimeEffects: true) -> cleanly returns to 'ready'
    const disabledChannel = createGcpLoopbackSshJobChannel({
      enabled: false,
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      loopbackPort: 49124,
      channelToken: 'ephemeral-tok',
    });
    const gcpDisabledChannel = new GcpComputeProvider({
      driverId: 'gcp-disabled-ch',
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport,
      scopedJobChannel: disabledChannel,
      acknowledgeNoGcpHardDollarCap: true,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(gcpDisabledChannel);
    const alloc4 = await previewAndProvision(
      manager,
      { driverId: 'gcp-disabled-ch', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 0.5 },
      { allocationId: 'alloc_presubmit_refuse' },
    );

    await expect(
      manager.submitJob(alloc4.id, {
        operationId: 'op_presubmit_refused',
        command: 'python3',
        args: ['noop.py'],
        files: [],
        timeoutSeconds: 30,
      }),
    ).rejects.toMatchObject({ code: 'JOB_FAILED' });

    // Proven zero side effects -> returned to 'ready' and outbox marked 'failed' (not uncertain)!
    expect(manager.getAllocation(alloc4.id)?.state).toBe('ready');
    const preRefuseOutbox = db.rawDb
      .prepare('SELECT state FROM outbox WHERE operation_id = ?')
      .get('op_presubmit_refused') as { state: string } | undefined;
    expect(preRefuseOutbox?.state).toBe('failed');
  });

  it('prices e2-small/e2-medium tiers with non-CPU overhead, binds tier+rate into approval proposal, and preserves actual tier metering across restart', async () => {
    const vms = new Map<string, { id: string; name: string; labels: Record<string, string>; status: string; creationTimestamp: string }>();

    const transport: GcpHttpTransport = async (req) => {
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname.endsWith('/instances')) {
        const body = JSON.parse(req.body ?? '{}') as { name: string; labels: Record<string, string> };
        vms.set(body.name, {
          id: '710000000805',
          name: body.name,
          labels: body.labels,
          status: 'RUNNING',
          creationTimestamp: new Date(nowMs).toISOString(),
        });
        return { status: 200, bodyText: JSON.stringify({ name: 'op-tier-ins', operationType: 'insert',
          clientOperationId: new URL(req.url).searchParams.get('requestId'), targetLink: req.url.split('?')[0] + '/' + body.name,
          status: 'DONE', targetId: '710000000805' }) };
      }
      if (req.method === 'GET' && url.pathname.includes('/instances/')) {
        const name = url.pathname.split('/instances/')[1]!;
        const vm = vms.get(name);
        if (!vm) return { status: 404, bodyText: '{}' };
        // Deliberately omit machineType in GET response to prove manager's persisted rate prevents e2-micro reset across restart!
        return { status: 200, bodyText: JSON.stringify(vm) };
      }
      if (req.method === 'DELETE' && url.pathname.includes('/instances/')) {
        const name = url.pathname.split('/instances/')[1]!;
        vms.delete(name);
        return { status: 200, bodyText: JSON.stringify({ name: 'op-tier-del', status: 'DONE' }) };
      }
      return { status: 404, bodyText: '{}' };
    };

    const gcp = new GcpComputeProvider({
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      defaultMachineType: 'e2-micro',
      allowedMachineTypes: ['e2-micro', 'e2-small', 'e2-medium'],
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport,
      acknowledgeNoGcpHardDollarCap: true,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(gcp);

    const microPreview = await manager.previewLease({
      driverId: 'gcp-compute',
      ttlSeconds: 1800,
      budgetCapUsd: 0.5,
      spec: { machineType: 'e2-micro' },
    });
    const smallPreview = await manager.previewLease({
      driverId: 'gcp-compute',
      ttlSeconds: 1800,
      budgetCapUsd: 0.5,
      spec: { machineType: 'e2-small' },
    });
    const mediumPreview = await manager.previewLease({
      driverId: 'gcp-compute',
      ttlSeconds: 1800,
      budgetCapUsd: 0.5,
      spec: { machineType: 'e2-medium' },
    });

    expect(microPreview.resolvedTier).toBe('e2-micro');
    expect(smallPreview.resolvedTier).toBe('e2-small');
    expect(mediumPreview.resolvedTier).toBe('e2-medium');
    expect(smallPreview.includesNonCpuEstimate).toBe(true);
    expect(mediumPreview.includesNonCpuEstimate).toBe(true);
    expect(mediumPreview.costUncertaintyNote).toMatch(/NOT confirmed GCP invoice billing/i);
    expect(smallPreview.estimatedUsdPerHour).toBeGreaterThan(GCP_VALIDATION_MACHINE_TIERS['e2-small']!.estimatedUsdPerHour);
    expect(mediumPreview.estimatedUsdPerHour).toBeGreaterThan(smallPreview.estimatedUsdPerHour);
    expect(smallPreview.estimatedUsdPerHour).toBeGreaterThan(microPreview.estimatedUsdPerHour);

    // Tampering tier from e2-micro preview to e2-medium on provision MUST be rejected by single-use proposal binding!
    await expect(
      manager.provisionAllocation({
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 1800,
        budgetCapUsd: 0.5,
        spec: { machineType: 'e2-medium' },
        approvalProposalToken: microPreview.approvalProposalToken,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

    // Provision e2-medium with its matching proposal token
    const mediumAlloc = await manager.provisionAllocation(
      {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 1800,
        budgetCapUsd: 0.5,
        spec: { machineType: 'e2-medium' },
        approvalProposalToken: mediumPreview.approvalProposalToken,
      },
      { allocationId: 'alloc_e2_medium_restart' },
    );

    // Verify metadata_json persisted resolvedTier, normalized spec, and actual e2-medium rate
    const events = manager.getEvents(mediumAlloc.id);
    const provEvt = events.find((e) => e.toState === 'provisioning')!;
    expect(provEvt.metadata.resolvedTier).toBe('e2-medium');
    expect(provEvt.metadata.estimatedUsdPerHour).toBe(mediumPreview.estimatedUsdPerHour);
    expect(provEvt.metadata.includesNonCpuEstimate).toBe(true);

    // Simulate process restart with fresh manager + fresh GcpComputeProvider (empty instanceMachineTypes!)
    manager.dispose();
    nowMs += 900_000; // 15 minutes elapsed

    const restartedMgr = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      budgetMeterIntervalMs: 0,
    });
    const freshGcp = new GcpComputeProvider({
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      defaultMachineType: 'e2-micro',
      allowedMachineTypes: ['e2-micro', 'e2-small', 'e2-medium'],
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    await restartedMgr.registerProvider(freshGcp);
    await restartedMgr.reconcileOnStartup(new Date(nowMs));

    const snap = await restartedMgr.meterAllocation(mediumAlloc.id);
    // MUST preserve e2-medium rate across restart — NEVER reset to cheaper e2-micro!
    expect(snap.estimatedUsdPerHour).toBe(mediumPreview.estimatedUsdPerHour);
    expect(snap.accruedUsd).toBeGreaterThanOrEqual(Number(((900 / 3600) * mediumPreview.estimatedUsdPerHour).toFixed(6)));
    restartedMgr.dispose();
  });

  it('pins createGcpHttpsTransport strictly to https://compute.googleapis.com/compute/v1, enforces explicit env token provider, and executes loopback scoped channel with 0 outbound calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. Explicit env token provider refuses ambient ADC/gcloud vars and fails closed when unset
    expect(() => createEnvGcpAccessTokenProvider('GOOGLE_APPLICATION_CREDENTIALS')).toThrow(/ambient/i);
    expect(() => createEnvGcpAccessTokenProvider('CLOUDSDK_AUTH_ACCESS_TOKEN')).toThrow(/ambient/i);
    const missingTok = createEnvGcpAccessTokenProvider('LATTICE_GCP_ACCESS_TOKEN', { env: {} });
    expect(() => missingTok.getAccessToken()).toThrow(/unset or empty/i);
    const validTok = createEnvGcpAccessTokenProvider('LATTICE_GCP_ACCESS_TOKEN', {
      env: { LATTICE_GCP_ACCESS_TOKEN: 'explicit-short-lived-token' },
    });
    expect(validTok.getAccessToken()).toEqual({ accessToken: 'explicit-short-lived-token' });

    // 2. First-party production HTTPS transport refuses non-HTTPS, non-GCE hosts, non-443 ports, credentials, and bad paths
    const seenHttpsOpts: Array<Record<string, unknown>> = [];
    const fakeHttpsRequest = ((opts: Record<string, unknown>, cb: (res: EventEmitter & { statusCode?: number; headers: Record<string, string> }) => void) => {
      seenHttpsOpts.push(opts);
      const reqEmitter = Object.assign(new EventEmitter(), {
        write: () => true,
        end: () => {
          const resEmitter = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            destroy: () => undefined,
          });
          cb(resEmitter);
          resEmitter.emit('data', Buffer.from(JSON.stringify({ status: 'DONE' }), 'utf8'));
          resEmitter.emit('end');
        },
        destroy: () => undefined,
      });
      return reqEmitter;
    }) as unknown as typeof https.request;

    const prodTransport = createGcpHttpsTransport({ httpsRequest: fakeHttpsRequest });

    for (const badUrl of [
      'http://compute.googleapis.com/compute/v1/projects/p/zones/z/instances',
      'https://169.254.169.254/compute/v1/projects/p/zones/z/instances',
      'https://evil.example.com/compute/v1/projects/p/zones/z/instances',
      'https://compute.googleapis.com:8443/compute/v1/projects/p/zones/z/instances',
      Object.assign(new URL('https://compute.googleapis.com/compute/v1/projects/p/zones/z/instances'), { username: 'user', password: 'pass' }).toString(),
      'https://compute.googleapis.com/storage/v1/b/bucket',
      'https://compute.googleapis.com/compute/v1/../v2/projects/p',
    ]) {
      await expect(
        prodTransport({ method: 'GET', url: badUrl, headers: {} }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(seenHttpsOpts).toHaveLength(0);

    // Allowed pinned URL passes through with strict TLS 1.2+ verification
    const okRes = await prodTransport({
      method: 'GET',
      url: 'https://compute.googleapis.com/compute/v1/projects/lattice-val-01/zones/us-central1-a/instances',
      headers: { authorization: 'Bearer explicit-short-lived-token' },
    });
    expect(okRes.status).toBe(200);
    expect(seenHttpsOpts).toHaveLength(1);
    expect(seenHttpsOpts[0]).toMatchObject({
      protocol: 'https:',
      hostname: 'compute.googleapis.com',
      port: 443,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });

    // 3. First-party loopback SSH scoped channel executes submitJob, cancelJob, collectArtifacts via injectable seam
    const channelReqs: GcpScopedChannelRequest[] = [];
    const artifactPayload = Buffer.from(JSON.stringify({ ok: true }), 'utf8');
    const channel = createGcpLoopbackSshJobChannel({
      enabled: true,
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      loopbackPort: 49200,
      channelToken: 'scoped-ephemeral-token',
      transport: async (req) => {
        channelReqs.push(req);
        const jobBinding = req.headers['x-lattice-job-binding'];
        if (req.url.endsWith('/run')) {
          return { status: 200, bodyText: JSON.stringify({ jobBinding, exitCode: 0, summary: 'scoped run ok' }) };
        }
        if (req.url.endsWith('/cancel')) {
          return { status: 200, bodyText: JSON.stringify({ jobBinding, cancelled: true, workloadExited: true }) };
        }
        if (req.url.endsWith('/artifacts')) {
          return {
            status: 200,
            bodyText: JSON.stringify({ jobBinding, artifacts: [
              {
                relativePath: 'reports/out.json',
                contentBase64: artifactPayload.toString('base64'),
                sha256: sha256Of(artifactPayload.toString('utf8')),
                mediaType: 'application/json',
              },
            ] }),
          };
        }
        return { status: 404, bodyText: '{}' };
      },
    });

    const ref = `projects/lattice-val-01/zones/us-central1-a/instances/${deriveGcpInstanceName('alloc_ch')}`;
    const identity = { receiverId: 'receiver-1', allocationId: 'alloc_ch', bindingId: 'binding-1', instanceId: '345' };
    const runOut = await channel.submitJob(ref, {
      operationId: 'op_ch_1',
      command: 'python3',
      args: ['eval.py'],
      files: [],
      timeoutSeconds: 10,
    }, { identity });
    expect(runOut).toEqual({ exitCode: 0, summary: 'scoped run ok' });
    expect(await channel.cancelJob(ref, 'op_ch_1', undefined, identity)).toMatchObject({ cancelled: true, workloadExited: true });
    const arts = await channel.collectArtifacts(ref, 'op_ch_1', identity);
    expect(arts).toHaveLength(1);
    expect(arts[0]!.relativePath).toBe('reports/out.json');
    expect(channelReqs.every((r) => r.url.startsWith('http://127.0.0.1:49200/v1/jobs/'))).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
