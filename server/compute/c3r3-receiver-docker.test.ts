import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LatticeDb } from '../db/lattice-db.js';
import {
  ComputeAllocationManager,
  createGcpLoopbackSshJobChannel,
  createGcpScopedWorkloadReceiver,
  deriveGcpBindingId,
  deriveGcpRequestIdUuid,
  deriveGcpInstanceName,
  DockerComputeProvider,
  GcpComputeProvider,
  sanitizeGcpLabelValue,
  type ComputeStagedBundleFile,
  type DockerCommandOptions,
  type DockerCommandRunner,
  type GcpHttpRequest,
  type GcpHttpTransport,
  type GcpScopedWorkloadReceiver,
} from './index.js';

const VALID_PINNED_DIGEST =
  'ghcr.io/lattice-aspect/minimal-runner@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const UNAPPROVED_PINNED_DIGEST =
  'ghcr.io/lattice-aspect/other-runner@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeStagedFile(relativePath: string, contentUtf8: string): ComputeStagedBundleFile {
  const buf = Buffer.from(contentUtf8, 'utf8');
  return {
    relativePath,
    sha256: createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.byteLength,
    contentBase64: buf.toString('base64'),
  };
}

import { GCP_JOB_HEADER, gcpJobBinding, type GcpJobRecipient } from './providers/gcp-job-binding.js';

const recipients = new Map<number, GcpJobRecipient & { expectedExternalInstanceRef: string }>();
function boundHeaders(port: number, path: string) {
  const r = recipients.get(port);
  const job = /^\/v1\/jobs\/([^/]+)\/(run|cancel|artifacts)/.exec(path);
  return r && job ? { [GCP_JOB_HEADER]: gcpJobBinding(r, r.expectedExternalInstanceRef, decodeURIComponent(job[1]!), job[2]!) } : {};
}

function httpLoopbackRequest(params: {
  readonly port: number;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}): Promise<{ readonly status: number; readonly bodyText: string }> {
  return new Promise((resolve, reject) => {
    const bodyBuf = params.body !== undefined ? Buffer.from(params.body, 'utf8') : undefined;
    const req = http.request(
      {
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: params.port,
        method: params.method,
        path: params.path,
        headers: {
          ...boundHeaders(params.port, params.path),
          ...(params.headers ?? {}),
          ...(bodyBuf !== undefined ? { 'content-length': String(bodyBuf.byteLength) } : {}),
        },
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}

interface MockGceVm {
  id: string;
  name: string;
  zone: string;
  selfLink: string;
  status: string;
  machineType: string;
  labels: Record<string, string>;
  metadata: { items: Array<{ key: string; value: string }> };
  creationTimestamp: string;
}

function createMockGceHarness(params: { readonly projectId: string; readonly zone: string; readonly now: () => Date }) {
  const requests: GcpHttpRequest[] = [];
  const vms = new Map<string, MockGceVm>();
  const insertOps: Array<{
    readonly name: string;
    readonly operationType: 'insert';
    readonly clientOperationId?: string;
    readonly status: 'DONE' | 'RUNNING' | 'PENDING';
    readonly targetLink: string;
    readonly targetId: string;
  }> = [];
  let nextNumericId = 710000000001;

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
      const selfLink = `https://www.googleapis.com/compute/v1/projects/${params.projectId}/zones/${params.zone}/instances/${body.name}`;
      vms.set(body.name, {
        id,
        name: body.name,
        zone: `https://www.googleapis.com/compute/v1/projects/${params.projectId}/zones/${params.zone}`,
        selfLink,
        status: 'RUNNING',
        machineType: body.machineType,
        labels: { ...body.labels },
        metadata: { items: [...(body.metadata?.items ?? [])] },
        creationTimestamp: params.now().toISOString(),
      });
      insertOps.push({
        name: `op-ins-${id}`,
        operationType: 'insert',
        status: 'DONE',
        targetLink: selfLink,
        targetId: id,
      });
      return { status: 200, bodyText: JSON.stringify({ name: `op-ins-${id}`, operationType: 'insert',
        clientOperationId: new URL(req.url).searchParams.get('requestId'), targetLink: req.url.split('?')[0] + '/' + body.name,
        status: 'DONE', targetId: id }) };
    }

    if (req.method === 'GET' && pathname.endsWith('/instances')) {
      const filter = parsedUrl.searchParams.get('filter') ?? '';
      const targetLabel = filter.replace(/^labels\.lattice-allocation-id=/, '');
      const items = [...vms.values()].filter((vm) => vm.labels['lattice-allocation-id'] === targetLabel);
      return { status: 200, bodyText: JSON.stringify({ items }) };
    }

    if (req.method === 'GET' && pathname.endsWith('/operations')) {
      return { status: 200, bodyText: JSON.stringify({ items: insertOps }) };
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

  return { requests, vms, insertOps, transport };
}

describe('Batch C Candidate 1 r4 — C3R-3 (Audited Loopback GcpScopedWorkloadReceiver, VM/Health Binding, No-Hard-Cap Opt-In, Docker Local Pinning & Conclusive Absence)', () => {
  let tmpDir: string;
  let fakeDockerBinary: string;
  let db: LatticeDb;
  let nowMs: number;
  let manager: ComputeAllocationManager;
  const activeReceivers: GcpScopedWorkloadReceiver[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c3r3-'));
    fakeDockerBinary = path.join(tmpDir, process.platform === 'win32' ? 'docker.exe' : 'docker');
    fs.writeFileSync(fakeDockerBinary, '');
    nowMs = Date.parse('2026-12-09T18:00:00.000Z');
    db = LatticeDb.open(tmpDir, { now: () => new Date(nowMs) });
    manager = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      vaultPath: path.join(tmpDir, 'owner-vault'),
      dataDir: path.join(tmpDir, 'app-data'),
      budgetMeterIntervalMs: 0,
      jobCancelTimeoutMs: 2_000,
      providerLookupTimeoutMs: 1_000,
    });
  });

  afterEach(async () => {
    while (activeReceivers.length > 0) {
      const rcv = activeReceivers.pop();
      if (rcv) {
        await rcv.close().catch(() => undefined);
      }
    }
    manager?.dispose();
    vi.restoreAllMocks();
    if (db) {
      try { db.close(); } catch { /* already closed */ }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces 127.0.0.1-only bind, timingSafeEqual Bearer auth, Host guard, path-traversal refusal, and real child-process run/artifacts/cancel on GcpScopedWorkloadReceiver', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const allocId = 'alloc_rcv_unit';
    const projectId = 'lattice-val-01';
    const zone = 'us-central1-a';
    const instanceName = deriveGcpInstanceName(allocId);
    const bindingId = deriveGcpBindingId(projectId, zone, allocId);

    // 1. Synchronously refuses non-loopback bindHost and missing token
    for (const badHost of ['0.0.0.0', '::', '::1', '192.168.1.50', 'localhost']) {
      expect(() =>
        createGcpScopedWorkloadReceiver({
          bindHost: badHost,
          bindingId,
          allocationId: allocId,
          projectId,
          zone,
          instanceName,
          instanceId: '710000000001',
          bearerToken: 'secret-per-instance-tok',
        }),
      ).toThrow(/non-loopback|127\.0\.0\.1/i);
    }
    expect(() =>
      createGcpScopedWorkloadReceiver({
        bindingId,
        allocationId: allocId,
        projectId,
        zone,
        instanceName,
        instanceId: '710000000001',
        bearerToken: '   ',
      }),
    ).toThrow(/bearerToken/i);

    // 2. Real disposable loopback receiver on 127.0.0.1:0
    const token = 'per-instance-secret-token-xyz-987';
    const receiver = createGcpScopedWorkloadReceiver({
      port: 0,
      receiverId: 'rcv_unit_01',
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId: '710000000001',
      bearerToken: token,
      now: () => new Date(nowMs),
    });
    activeReceivers.push(receiver);
    const addr = await receiver.start();
    recipients.set(addr.port, receiver);
    expect(addr.host).toBe('127.0.0.1');
    expect(addr.port).toBeGreaterThan(0);

    // 3. Rejects missing/wrong Bearer token (401, never leaks secret) and non-loopback Host header (403)
    const noAuth = await httpLoopbackRequest({ port: addr.port, method: 'GET', path: '/v1/health' });
    expect(noAuth.status).toBe(401);
    expect(noAuth.bodyText).not.toContain(token);

    const badAuth = await httpLoopbackRequest({
      port: addr.port,
      method: 'GET',
      path: '/v1/health',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(badAuth.status).toBe(401);
    expect(badAuth.bodyText).not.toContain(token);

    const badHostRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'GET',
      path: '/v1/health',
      headers: { host: 'evil.example.com', authorization: `Bearer ${token}` },
    });
    expect(badHostRes.status).toBe(403);

    // 4. Authenticated GET /v1/health returns exact bound identity
    const healthRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'GET',
      path: '/v1/health',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(healthRes.status).toBe(200);
    expect(JSON.parse(healthRes.bodyText)).toEqual({
      ok: true,
      receiverId: 'rcv_unit_01',
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId: '710000000001',
      capabilityScope: 'scoped_validation_receiver',
      version: '1.1.0',
    });

    // 5. Rejects path traversal and SHA-256 hash mismatch on POST /v1/jobs/:id/run BEFORE writing/spawning
    const traversalRun = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_trav/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_trav',
        allocationId: allocId,
        bindingId,
        command: 'scoped-validation',
        args: [],
        timeoutSeconds: 10,
        files: [makeStagedFile('../escape.txt', 'nope')],
      }),
    });
    expect(traversalRun.status).toBe(400);
    expect(JSON.parse(traversalRun.bodyText).code).toBe('UNSAFE_PATH');

    const badHashRun = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_badhash/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_badhash',
        allocationId: allocId,
        bindingId,
        command: 'scoped-validation',
        args: [],
        timeoutSeconds: 10,
        files: [{
          relativePath: 'input.json',
          sizeBytes: 2,
          sha256: '0'.repeat(64),
          contentBase64: Buffer.from('{}', 'utf8').toString('base64'),
        }],
      }),
    });
    expect(badHashRun.status).toBe(400);
    expect(JSON.parse(badHashRun.bodyText).code).toBe('HASH_MISMATCH');

    // 6. Runs real bounded child process, writes deterministic JSON manifest, serves SHA-256 artifacts & bounded ?path= retrieval
    const inputManifest = JSON.stringify({ recipeId: 'z-image-turbo', promptSummary: 'C3R-3 smoke' });
    const runRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_valid_1/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_valid_1',
        allocationId: allocId,
        bindingId,
        command: '/bin/sh',
        args: ['/workspace/in/creative-studio/run-validation.sh'],
        timeoutSeconds: 15,
        files: [makeStagedFile('creative-studio/input-manifest.json', inputManifest)],
      }),
    });
    expect(runRes.status).toBe(200);
    const runJson = JSON.parse(runRes.bodyText) as {
      ok: boolean;
      exitCode: number;
      status: string;
      artifacts: Array<{ relativePath: string; sizeBytes: number; sha256: string }>;
    };
    expect(runJson.ok).toBe(true);
    expect(runJson.exitCode).toBe(0);
    expect(runJson.status).toBe('completed');
    expect(runJson.artifacts).toHaveLength(1);
    expect(runJson.artifacts[0]!.relativePath).toBe('creative-manifest.json');

    // Bounded artifact listing & single-file retrieval, plus path traversal refusal on ?path=
    const listArtRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'GET',
      path: '/v1/jobs/op_valid_1/artifacts',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listArtRes.status).toBe(200);
    const listArtJson = JSON.parse(listArtRes.bodyText) as {
      artifacts: Array<{ relativePath: string; sha256: string; sizeBytes: number; contentBase64: string }>;
    };
    expect(listArtJson.artifacts).toHaveLength(1);
    const decoded = Buffer.from(listArtJson.artifacts[0]!.contentBase64, 'base64');
    expect(decoded.byteLength).toBe(listArtJson.artifacts[0]!.sizeBytes);
    expect(createHash('sha256').update(decoded).digest('hex')).toBe(listArtJson.artifacts[0]!.sha256);

    const singleArtRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'GET',
      path: '/v1/jobs/op_valid_1/artifacts?path=creative-manifest.json',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(singleArtRes.status).toBe(200);
    expect(JSON.parse(singleArtRes.bodyText).artifact.sha256).toBe(listArtJson.artifacts[0]!.sha256);

    const escapeArtRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'GET',
      path: '/v1/jobs/op_valid_1/artifacts?path=../in/creative-studio/input-manifest.json',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(escapeArtRes.status).toBe(400);
    expect(JSON.parse(escapeArtRes.bodyText).code).toBe('UNSAFE_PATH');

    // 7. Real active child process cancellation kills process cleanly & is idempotent on repeat
    const longRunPromise = httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_cancel_real/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_cancel_real',
        allocationId: allocId,
        bindingId,
        command: 'scoped-validation',
        args: ['--delay-ms', '15000'],
        timeoutSeconds: 30,
        files: [],
      }),
    });
    // Wait briefly for child process to spawn
    await new Promise((resolve) => setTimeout(resolve, 150));

    // A valid bearer alone cannot retarget Cancel or download another operation's output.
    for (const [id, action] of [['op_cancel_real', 'cancel'], ['op_valid_1', 'artifacts']] as const) {
      for (const binding of ['', gcpJobBinding(receiver, receiver.expectedExternalInstanceRef, 'different-op', action),
        gcpJobBinding({ ...receiver.getHealthPayload(), receiverId: 'other-receiver' }, receiver.expectedExternalInstanceRef, id, action)]) {
        const wrong = await httpLoopbackRequest({
          port: addr.port, method: action === 'cancel' ? 'POST' : 'GET', path: '/v1/jobs/' + id + '/' + action,
          headers: { authorization: 'Bearer ' + token, [GCP_JOB_HEADER]: binding },
        });
        expect(wrong.status).toBe(403);
        expect(wrong.bodyText).not.toContain('contentBase64');
      }
    }
    expect(receiver.getActiveChildCount()).toBe(1);
    const cancel1 = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_cancel_real/cancel',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Owner cancelled test' }),
    });
    expect(cancel1.status).toBe(200);
    expect(JSON.parse(cancel1.bodyText)).toMatchObject({
      cancelled: true,
      status: 'cancelled',
      workloadExited: true,
      allocationReusable: true,
    });

    const longRunRes = await longRunPromise;
    expect(longRunRes.status).toBe(409);

    // Idempotent second cancel
    const cancel2 = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_cancel_real/cancel',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(cancel2.status).toBe(200);
    expect(JSON.parse(cancel2.bodyText)).toMatchObject({
      cancelled: true,
      status: 'cancelled',
      workloadExited: true,
      allocationReusable: true,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('runs end-to-end GCP provision -> /v1/health identity match -> submitJob -> SHA-256 artifacts -> cancel -> stop/delete with real receiver and fails closed on wrong VM / expired token / GCE drift', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const projectId = 'lattice-val-01';
    const zone = 'us-central1-a';
    const allocId = 'alloc_c3r3_e2e';
    const instanceName = deriveGcpInstanceName(allocId);
    const bindingId = deriveGcpBindingId(projectId, zone, allocId);
    const channelSecret = 'ephemeral-channel-secret-never-in-gce-metadata';

    const gce = createMockGceHarness({ projectId, zone, now: () => new Date(nowMs) });

    // Start real loopback receiver matching the deterministic VM binding and numeric GCE instanceId (710000000001)
    const receiver = createGcpScopedWorkloadReceiver({
      port: 0,
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId: '710000000001',
      bearerToken: channelSecret,
      now: () => new Date(nowMs),
    });
    activeReceivers.push(receiver);
    const rcvAddr = await receiver.start();

    const gcp = new GcpComputeProvider({
      driverId: 'gcp-compute',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-gce-api' }) },
      transport: gce.transport,
      workloadEndpoint: {
        enabled: true,
        loopbackPort: rcvAddr.port,
        channelToken: channelSecret,
      },
      acknowledgeNoGcpHardDollarCap: true,
      maxValidationBudgetUsd: 1.0,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(gcp);

    // 1. Provision embeds non-secret ownership labels/metadata (ZERO secrets!) and captures numeric instanceId
    const preview = await manager.previewLease({
      driverId: 'gcp-compute',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
      spec: { machineType: 'e2-micro' },
    });
    expect(preview.available).toBe(true);
    expect(preview.executionReady).toBe(true);
    expect(preview.budgetCapAcknowledged).toBe(true);
    expect(preview.maxValidationBudgetUsd).toBe(1.0);
    expect(preview.defaultMachineType).toBe('e2-micro');
    expect(preview.allowedMachineTypes).toEqual(['e2-micro', 'e2-small', 'e2-medium']);

    const alloc = await manager.provisionAllocation(
      {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
        spec: { machineType: 'e2-micro' },
        approvalProposalToken: preview.approvalProposalToken,
      },
      { allocationId: allocId },
    );
    expect(alloc.state).toBe('ready');

    const insertReq = gce.requests.find((r) => r.method === 'POST' && r.url.includes('/instances?'))!;
    expect(insertReq.body).not.toContain(channelSecret);
    expect(insertReq.body).not.toContain('tok-gce-api');
    const insertBody = JSON.parse(insertReq.body ?? '{}') as {
      labels: Record<string, string>;
      metadata: { items: Array<{ key: string; value: string }> };
    };
    expect(insertBody.labels).toMatchObject({
      'lattice-allocation-id': sanitizeGcpLabelValue(allocId),
      'lattice-managed-by': 'lattice-aspect',
      'aos-allocation-id': sanitizeGcpLabelValue(allocId),
      'aos-binding-id': bindingId,
      'aos-owner': 'lattice-aspect',
    });
    expect(insertBody.metadata.items).toEqual(
      expect.arrayContaining([
        { key: 'aos-allocation-id', value: allocId },
        { key: 'aos-binding-id', value: bindingId },
        { key: 'aos-owner', value: 'lattice-aspect' },
      ]),
    );
    expect(gcp.getRecordedInstanceIdentity(alloc.externalInstanceRef!)).toMatchObject({
      instanceName,
      bindingId,
      allocationId: allocId,
      instanceId: '710000000001',
    });

    // 2. End-to-end submitJob -> /v1/health verified -> staged input -> SHA-256 artifact pulled through manager
    const taskJson = JSON.stringify({ modelRef: 'gemma-3-12b-q4', taskKind: 'eval' });
    const jobRes = await manager.submitJob(alloc.id, {
      operationId: 'op_e2e_run_1',
      command: '/bin/sh',
      args: ['/workspace/in/local-ai/run-validation.sh'],
      files: [makeStagedFile('local-ai/input-task.json', taskJson)],
      timeoutSeconds: 20,
    });
    expect(jobRes.exitCode).toBe(0);

    const pulled = await manager.pullArtifacts(alloc.id, 'op_e2e_run_1');
    expect(pulled).toHaveLength(1);
    expect(pulled[0]!.record.relativePath).toBe('local-ai-report.json');
    expect(pulled[0]!.record.sha256).toBe(createHash('sha256').update(pulled[0]!.bytes).digest('hex'));
    const reportBody = JSON.parse(pulled[0]!.bytes.toString('utf8')) as {
      consumer: string;
      bindingId: string;
      allocationId: string;
      status: string;
    };
    expect(reportBody).toMatchObject({
      consumer: 'local-ai-cockpit',
      bindingId,
      allocationId: allocId,
      status: 'validated',
    });

    // 3. Wrong-VM receiver (/v1/health instanceId or bindingId mismatch) fails closed BEFORE /run with zero runtime effects!
    const rogueReceiver = createGcpScopedWorkloadReceiver({
      port: 0,
      bindingId: 'bnd-wrong-vm-binding-0000',
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId: '999999999999',
      bearerToken: channelSecret,
    });
    activeReceivers.push(rogueReceiver);
    const rogueAddr = await rogueReceiver.start();

    const gcpRogue = new GcpComputeProvider({
      driverId: 'gcp-rogue',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-gce-api' }) },
      transport: gce.transport,
      workloadEndpoint: {
        enabled: true,
        loopbackPort: rogueAddr.port,
        channelToken: channelSecret,
      },
      acknowledgeNoGcpHardDollarCap: true,
      now: () => new Date(nowMs),
    });
    gcpRogue.rehydrateResourceIdentity(manager.getDurableResourceIdentity(alloc.id)!);
    await expect(
      gcpRogue.submitJob(alloc.externalInstanceRef!, {
        operationId: 'op_rogue_1',
        command: 'scoped-validation',
        args: [],
        files: [],
        timeoutSeconds: 10,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', noRuntimeEffects: true });

    // 4. Expired token on receiver fails closed on /v1/health before /run!
    const expiredReceiver = createGcpScopedWorkloadReceiver({
      port: 0,
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId: '710000000001',
      bearerToken: channelSecret,
      tokenExpiresAtMs: nowMs - 1_000,
      now: () => new Date(nowMs),
    });
    activeReceivers.push(expiredReceiver);
    const expiredAddr = await expiredReceiver.start();

    const gcpExpired = new GcpComputeProvider({
      driverId: 'gcp-expired',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-gce-api' }) },
      transport: gce.transport,
      workloadEndpoint: {
        enabled: true,
        loopbackPort: expiredAddr.port,
        channelToken: channelSecret,
      },
      acknowledgeNoGcpHardDollarCap: true,
      now: () => new Date(nowMs),
    });
    gcpExpired.rehydrateResourceIdentity(manager.getDurableResourceIdentity(alloc.id)!);
    await expect(
      gcpExpired.submitJob(alloc.externalInstanceRef!, {
        operationId: 'op_expired_tok',
        command: 'scoped-validation',
        args: [],
        files: [],
        timeoutSeconds: 10,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', noRuntimeEffects: true });

    // 5. Malformed / tampered artifact response from channel fails closed
    const badArtifactChannel = createGcpLoopbackSshJobChannel({
      enabled: true,
      projectId,
      zone,
      loopbackPort: rcvAddr.port,
      channelToken: channelSecret,
      transport: async req => ({
        status: 200,
        bodyText: JSON.stringify({
          jobBinding: req.headers[GCP_JOB_HEADER],
          artifacts: [{
            relativePath: 'report.json',
            contentBase64: Buffer.from('{"tampered":true}', 'utf8').toString('base64'),
            sha256: sha256Of('{"tampered":false}'),
            mediaType: 'application/json',
          }],
        }),
      }),
    });
    await expect(
      badArtifactChannel.collectArtifacts(alloc.externalInstanceRef!, 'op_tampered', receiver),
    ).rejects.toMatchObject({ code: 'ARTIFACT_HASH_MISMATCH' });

    // 6. Live GCE VM drift (recreated VM with new numeric instanceId OR stripped binding label) refuses submitJob, stop, AND delete!
    const liveVm = gce.vms.get(instanceName)!;
    const originalId = liveVm.id;
    liveVm.id = '719999999999'; // Simulated recreated same-name VM!

    const stopCountBefore = gce.requests.filter((r) => r.method === 'POST' && r.url.includes('/stop')).length;
    const deleteCountBefore = gce.requests.filter((r) => r.method === 'DELETE').length;

    await expect(
      gcp.submitJob(alloc.externalInstanceRef!, {
        operationId: 'op_drift_submit',
        command: 'scoped-validation',
        args: [],
        files: [],
        timeoutSeconds: 10,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', noRuntimeEffects: true });

    const driftedCancel = await gcp.cancelJob(alloc.externalInstanceRef!, 'op_drift_stop');
    expect(driftedCancel.cancelled).toBe(false);
    expect(driftedCancel.allocationReusable).toBe(false);
    expect(driftedCancel.detail).toMatch(/instanceId drifted|Refused GCE instances\.stop/i);

    const driftedDestroy = await gcp.destroy(alloc.externalInstanceRef!);
    expect(driftedDestroy.outcome).toBe('cleanup_uncertain');
    expect(driftedDestroy.detail).toMatch(/instanceId drifted|Refused GCE instances\.delete/i);

    // ZERO stop or delete calls were sent against the recreated VM!
    expect(gce.requests.filter((r) => r.method === 'POST' && r.url.includes('/stop')).length).toBe(stopCountBefore);
    expect(gce.requests.filter((r) => r.method === 'DELETE').length).toBe(deleteCountBefore);

    // Also test label drift (restoring id, mutating aos-binding-id)
    liveVm.id = originalId;
    liveVm.labels['aos-binding-id'] = 'bnd-foreign-owner';
    const labelDriftDestroy = await gcp.destroy(alloc.externalInstanceRef!);
    expect(labelDriftDestroy.outcome).toBe('cleanup_uncertain');
    expect(gce.requests.filter((r) => r.method === 'DELETE').length).toBe(deleteCountBefore);

    // Restore original identity -> clean owner stop/destroy succeeds!
    liveVm.labels['aos-binding-id'] = bindingId;
    const cleaned = await manager.stopAllocation(alloc.id, 'Clean teardown after C3R-3 proof');
    expect(cleaned.state).toBe('cleaned');
    expect(gce.vms.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces acknowledgeNoGcpHardDollarCap (default false), maxValidationBudgetUsd, and lifecycle-only executionReady gating without EVER blocking inspect/stop/delete/retryCleanup', async () => {
    const projectId = 'lattice-val-01';
    const zone = 'us-central1-a';
    const gce = createMockGceHarness({ projectId, zone, now: () => new Date(nowMs) });

    // 1. Default acknowledgeNoGcpHardDollarCap is false -> fails closed on preview & provision (0 GCE POST /instances calls!)
    const unackGcp = new GcpComputeProvider({
      driverId: 'gcp-unack',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport: gce.transport,
      jobExecutor: async () => ({ exitCode: 0, summary: 'ok' }),
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(unackGcp);

    const unackCaps = manager.getProviderCapabilities('gcp-unack')!;
    expect(unackCaps.budgetCapAcknowledged).toBe(false);
    expect(unackCaps.executionReady).toBe(true);
    expect(unackCaps.defaultMachineType).toBe('e2-micro');
    expect(unackCaps.allowedMachineTypes).toEqual(['e2-micro', 'e2-small', 'e2-medium']);

    const unackPreview = await manager.previewLease({
      driverId: 'gcp-unack',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
    });
    expect(unackPreview.available).toBe(false);
    expect(unackPreview.budgetCapAcknowledged).toBe(false);
    expect(unackPreview.approvalProposalToken).toBeUndefined();
    expect(unackPreview.reason).toMatch(/acknowledgeNoGcpHardDollarCap/i);

    await expect(
      unackGcp.provision('alloc_unack_blocked', {
        driverId: 'gcp-unack',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_REQUIRED' });
    expect(gce.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    // 2. maxValidationBudgetUsd blocks over-budget preview & provision (0 GCE POST calls)
    const tightBudgetGcp = new GcpComputeProvider({
      driverId: 'gcp-tight-budget',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport: gce.transport,
      acknowledgeNoGcpHardDollarCap: true,
      maxValidationBudgetUsd: 0.0001,
      jobExecutor: async () => ({ exitCode: 0, summary: 'ok' }),
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(tightBudgetGcp);

    const tightPreview = await manager.previewLease({
      driverId: 'gcp-tight-budget',
      ttlSeconds: 1800,
      budgetCapUsd: 0.5,
    });
    expect(tightPreview.available).toBe(false);
    expect(tightPreview.maxValidationBudgetUsd).toBe(0.0001);
    expect(tightPreview.reason).toMatch(/maxValidationBudgetUsd/i);

    await expect(
      tightBudgetGcp.provision('alloc_over_val_budget', {
        driverId: 'gcp-tight-budget',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 1800,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect(gce.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    // 3. Lifecycle-only provider (no scopedJobChannel / workloadEndpoint / jobExecutor):
    //    reports executionReady: false and refuses consumer/job-required preview & provision!
    const lifecycleOnlyGcp = new GcpComputeProvider({
      driverId: 'gcp-lifecycle-only',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport: gce.transport,
      acknowledgeNoGcpHardDollarCap: true,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(lifecycleOnlyGcp);

    const lcCaps = manager.getProviderCapabilities('gcp-lifecycle-only')!;
    expect(lcCaps.executionReady).toBe(false);
    expect(lcCaps.executionReadyReason).toMatch(/lifecycle-only|workload execution channel/i);

    const consumerPreview = await manager.previewLease({
      driverId: 'gcp-lifecycle-only',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
      spec: { consumer: 'creative-studio', machineType: 'e2-micro' },
    });
    expect(consumerPreview.available).toBe(false);
    expect(consumerPreview.executionReady).toBe(false);
    expect(consumerPreview.approvalProposalToken).toBeUndefined();

    await expect(
      lifecycleOnlyGcp.provision('alloc_lc_consumer_blocked', {
        driverId: 'gcp-lifecycle-only',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
        spec: { requireExecution: true, machineType: 'e2-micro' },
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

    // 4. CRITICAL: acknowledgeNoGcpHardDollarCap: false + tiny maxValidationBudgetUsd NEVER blocks inspect, stop, delete, or retryCleanup!
    const existingAllocId = 'alloc_existing_cleanup';
    const existingVmName = deriveGcpInstanceName(existingAllocId);
    const existingBinding = deriveGcpBindingId(projectId, zone, existingAllocId);
    const existingRef = `projects/${projectId}/zones/${zone}/instances/${existingVmName}`;
    gce.vms.set(existingVmName, {
      id: '710000009999',
      name: existingVmName,
      zone: `https://www.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}`,
      selfLink: `https://www.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}/instances/${existingVmName}`,
      status: 'RUNNING',
      machineType: `zones/${zone}/machineTypes/e2-micro`,
      labels: {
        'lattice-allocation-id': sanitizeGcpLabelValue(existingAllocId),
        'lattice-managed-by': 'lattice-aspect',
        'aos-allocation-id': sanitizeGcpLabelValue(existingAllocId),
        'aos-binding-id': existingBinding,
        'aos-owner': 'lattice-aspect',
      },
      metadata: { items: [] },
      creationTimestamp: new Date(nowMs - 60_000).toISOString(),
    });
    gce.insertOps.push({
      name: 'op-ins-710000009999',
      clientOperationId: deriveGcpRequestIdUuid(`gcp-provision:${projectId}:${zone}:${existingAllocId}`),
      operationType: 'insert',
      status: 'DONE',
      targetLink: `https://www.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}/instances/${existingVmName}`,
      targetId: '710000009999',
    });

    const restrictedCleanupGcp = new GcpComputeProvider({
      driverId: 'gcp-unack-cleanup',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport: gce.transport,
      acknowledgeNoGcpHardDollarCap: false,
      maxValidationBudgetUsd: 0.000001,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(restrictedCleanupGcp);

    // findAllocationById works (read-only lookup without mutating custody)!
    const found = await restrictedCleanupGcp.findAllocationById(existingAllocId);
    expect(found).toMatchObject({
      found: true,
      externalInstanceRef: existingRef,
      allocation: {
        externalInstanceRef: existingRef,
        state: 'RUNNING',
        instanceId: '710000009999',
      },
    });

    // meterUsage works!
    const sample = await restrictedCleanupGcp.meterUsage(existingRef);
    expect(sample.meterUncertain).toBe(false);

    // Without durable identity rehydration, cancelJob fails closed; once rehydrated, stop succeeds even with acknowledgeNoGcpHardDollarCap: false!
    const unhydratedStop = await restrictedCleanupGcp.cancelJob(existingRef, 'op_cleanup_stop_unhydrated');
    expect(unhydratedStop.cancelled).toBe(false);
    restrictedCleanupGcp.rehydrateResourceIdentity({
      providerKind: 'gcp_ephemeral',
      externalInstanceRef: existingRef,
      allocationId: existingAllocId,
      projectId,
      zone,
      instanceName: existingVmName,
      bindingId: existingBinding,
      numericInstanceId: '710000009999',
    });
    const stopRes = await restrictedCleanupGcp.cancelJob(existingRef, 'op_cleanup_stop');
    expect(stopRes.cancelled).toBe(true);
    expect(gce.vms.get(existingVmName)?.status).toBe('TERMINATED');

    // Manager retryUncertainCleanup works even while acknowledgeNoGcpHardDollarCap is false!
    // Use a fresh un-rehydrated provider instance to also prove lost-create recovery via DONE insert op + targetId!
    const freshRestrictedCleanupGcp = new GcpComputeProvider({
      driverId: 'gcp-unack-cleanup',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      transport: gce.transport,
      acknowledgeNoGcpHardDollarCap: false,
      maxValidationBudgetUsd: 0.000001,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(freshRestrictedCleanupGcp);
    db.rawDb.prepare(
      `INSERT INTO compute_allocations(
        id, project_id, requested_by_session_id, driver_id, owner_approval_id,
        ttl_seconds, budget_cap_usd, state, external_instance_ref, ambient_credentials_mounted,
        created_at, expires_at, updated_at
      ) VALUES (?, NULL, NULL, 'gcp-unack-cleanup', 'apr_owner_valid', 300, 0.5, 'cleanup_uncertain', NULL, 0, ?, ?, ?)`,
    ).run(existingAllocId, new Date(nowMs).toISOString(), new Date(nowMs + 300_000).toISOString(), new Date(nowMs).toISOString());

    const retried = await manager.retryUncertainCleanup(existingAllocId);
    expect(retried.state).toBe('cleaned');
    expect(gce.vms.size).toBe(0);
  });

  it('pins Docker default context local --host upfront, refuses remote default contexts, stays immune to later context mutations, and enforces conclusiveAbsent custody semantics', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. No configured endpoint + remote default context -> fails closed with ZERO operational docker calls!
    const remoteInvocations: Array<{ args: readonly string[]; env?: Readonly<Record<string, string>> }> = [];
    const remoteDefaultRunner: DockerCommandRunner = async (_bin, args, opts) => {
      remoteInvocations.push({ args, env: opts?.env });
      if (args[0] === 'context' && args[1] === 'inspect') {
        return { exitCode: 0, stdout: 'ssh://operator@remote-gpu-host\n', stderr: '' };
      }
      throw new Error(`Operational docker command MUST NOT run against remote context: ${args.join(' ')}`);
    };

    const remoteDefaultProvider = new DockerComputeProvider({
      driverId: 'docker-remote-default',
      dockerBinary: fakeDockerBinary,
      defaultImage: VALID_PINNED_DIGEST,
      runner: remoteDefaultRunner,
      now: () => new Date(nowMs),
    });

    const remoteEst = await remoteDefaultProvider.estimateCostAndAvailability({
      driverId: 'docker-remote-default',
      ttlSeconds: 60,
      budgetCapUsd: 0.01,
    });
    expect(remoteEst.available).toBe(false);
    expect(remoteEst.executionReady).toBe(false);
    expect(remoteEst.reason).toMatch(/Refusing remote/i);
    expect(remoteInvocations).toHaveLength(1);
    expect(remoteInvocations[0]!.args[0]).toBe('context');

    await expect(
      remoteDefaultProvider.provision('alloc_remote_refused', {
        driverId: 'docker-remote-default',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 60,
        budgetCapUsd: 0.01,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    // Only context inspect calls occurred; zero run/ps/version/inspect calls!
    expect(remoteInvocations.every((i) => i.args[0] === 'context')).toBe(true);

    // 2. Local default context pinned once -> immune to later context mutation AND strips ambient DOCKER_* env vars!
    const prevEnv = {
      DOCKER_HOST: process.env.DOCKER_HOST,
      DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
      DOCKER_TLS_VERIFY: process.env.DOCKER_TLS_VERIFY,
      DOCKER_CERT_PATH: process.env.DOCKER_CERT_PATH,
    };
    process.env.DOCKER_HOST = 'tcp://attacker-remote:2375';
    process.env.DOCKER_CONTEXT = 'attacker-context';
    process.env.DOCKER_TLS_VERIFY = '1';
    process.env.DOCKER_CERT_PATH = '/tmp/attacker-certs';

    try {
      let currentDefaultEndpoint = 'npipe:////./pipe/docker_engine';
      let inspectFailureMode: 'none' | 'daemon_error' | 'timeout' | 'ambiguous' = 'none';
      const containers = new Map<string, { name: string; allocId: string; driverId: string; state: string }>();
      const pinInvocations: Array<{ args: readonly string[]; opts?: DockerCommandOptions }> = [];

      const pinnedRunner: DockerCommandRunner = async (_bin, args, opts) => {
        pinInvocations.push({ args, opts });
        if (args[0] === 'context' && args[1] === 'inspect') {
          return { exitCode: 0, stdout: `${currentDefaultEndpoint}\n`, stderr: '' };
        }
        expect(args[0]).toBe('--host');
        expect(args[1]).toBe('npipe:////./pipe/docker_engine');
        expect(opts?.env?.DOCKER_HOST).toBeUndefined();
        expect(opts?.env?.DOCKER_CONTEXT).toBeUndefined();
        expect(opts?.env?.DOCKER_TLS_VERIFY).toBeUndefined();
        expect(opts?.env?.DOCKER_CERT_PATH).toBeUndefined();

        const sub = args.slice(2);
        if (sub[0] === 'version') return { exitCode: 0, stdout: '27.5.1\n', stderr: '' };
        if (sub[0] === 'ps') {
          const filterIdx = sub.indexOf('--filter');
          const allocId = (filterIdx >= 0 ? sub[filterIdx + 1] ?? '' : '').replace(/^label=lattice\.allocation_id=/, '');
          const match = [...containers.entries()].find(([, c]) => c.allocId === allocId);
          return { exitCode: 0, stdout: match ? `${match[0]}\t${match[1].name}\t${match[1].state}\n` : '', stderr: '' };
        }
        if (sub[0] === 'inspect') {
          if (inspectFailureMode === 'daemon_error') {
            return { exitCode: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' };
          }
          if (inspectFailureMode === 'timeout') {
            throw new Error('Command timed out after 15000ms');
          }
          if (inspectFailureMode === 'ambiguous') {
            return { exitCode: 125, stdout: '', stderr: 'permission denied while trying to connect' };
          }
          const ref = sub[sub.length - 1]!;
          const foundEntry = containers.has(ref)
            ? [ref, containers.get(ref)!] as const
            : [...containers.entries()].find(([, c]) => c.name === ref);
          if (!foundEntry) {
            return { exitCode: 1, stdout: '', stderr: `Error: No such container: ${ref}` };
          }
          const [id, c] = foundEntry;
          const fmtIdx = sub.indexOf('--format');
          const fmt = fmtIdx >= 0 ? sub[fmtIdx + 1] ?? '' : '';
          if (fmt === '{{.Id}}') return { exitCode: 0, stdout: `${id}\n`, stderr: '' };
          if (fmt.includes('lattice.compute.ambient_credentials_mounted')) return { exitCode: 0, stdout: 'true|0|\n', stderr: '' };
          return { exitCode: 0, stdout: `${id}|/${c.name}|${c.state}|${c.allocId}|${c.driverId}\n`, stderr: '' };
        }
        if (sub[0] === 'run') {
          const nameIdx = sub.indexOf('--name');
          const name = sub[nameIdx + 1]!;
          const labelArg = sub.find((a) => a.startsWith('lattice.allocation_id=')) ?? '';
          const allocId = labelArg.replace('lattice.allocation_id=', '');
          const id = `ctr_pin_${containers.size + 1}`;
          containers.set(id, { name, allocId, driverId: 'docker-pinned', state: 'running' });
          return { exitCode: 0, stdout: `${id}\n`, stderr: '' };
        }
        if (sub[0] === 'stop') {
          const ref = sub[sub.length - 1]!;
          const c = containers.get(ref);
          if (c) c.state = 'exited';
          return { exitCode: 0, stdout: `${ref}\n`, stderr: '' };
        }
        if (sub[0] === 'rm') {
          const ref = sub[sub.length - 1]!;
          containers.delete(ref);
          return { exitCode: 0, stdout: `${ref}\n`, stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      };

      const pinnedProvider = new DockerComputeProvider({
        driverId: 'docker-pinned',
        dockerBinary: fakeDockerBinary,
        defaultImage: VALID_PINNED_DIGEST,
        allowedImages: [VALID_PINNED_DIGEST],
        runner: pinnedRunner,
        now: () => new Date(nowMs),
      });
      await manager.registerProvider(pinnedProvider);

      // Capabilities expose executionReady, defaultImage, allowedImages
      const caps = manager.getProviderCapabilities('docker-pinned')!;
      expect(caps).toMatchObject({
        executionReady: true,
        defaultImage: VALID_PINNED_DIGEST,
        allowedImages: [VALID_PINNED_DIGEST],
      });

      // Unapproved image digest is refused
      await expect(
        pinnedProvider.provision('alloc_bad_img', {
          driverId: 'docker-pinned',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 60,
          budgetCapUsd: 0.01,
          spec: { image: UNAPPROVED_PINNED_DIGEST },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

      // First estimate resolves & pins default context to local npipe
      const est = await manager.previewLease({
        driverId: 'docker-pinned',
        ttlSeconds: 60,
        budgetCapUsd: 0.01,
        spec: { image: VALID_PINNED_DIGEST },
      });
      expect(est.available).toBe(true);
      expect(est.defaultImage).toBe(VALID_PINNED_DIGEST);
      expect(est.allowedImages).toEqual([VALID_PINNED_DIGEST]);
      expect(pinnedProvider.getPinnedDaemonEndpoint()).toBe('npipe:////./pipe/docker_engine');

      // MUTATE Docker's default context to a remote TCP daemon AFTER verification!
      currentDefaultEndpoint = 'tcp://evil-remote-daemon:2375';

      // Subsequent provision, findAllocationById, and destroy MUST stay pinned to local --host and NEVER re-resolve context!
      const alloc = await manager.provisionAllocation(
        {
          driverId: 'docker-pinned',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 60,
          budgetCapUsd: 0.01,
          spec: { image: VALID_PINNED_DIGEST },
          approvalProposalToken: est.approvalProposalToken,
        },
        { allocationId: 'alloc_pin_immune' },
      );
      expect(alloc.state).toBe('ready');

      const contextInspectCalls = pinInvocations.filter((i) => i.args[0] === 'context');
      expect(contextInspectCalls).toHaveLength(1);

      // Destroy succeeds on pinned local endpoint
      const stopped = await manager.stopAllocation(alloc.id, 'Pin immunity teardown');
      expect(stopped.state).toBe('cleaned');
      expect(pinInvocations.filter((i) => i.args[0] === 'context')).toHaveLength(1);

      // 3. Docker findAllocationById conclusiveAbsent: true vs false & manager custody preservation!
      // Insert a missing-ref 'cleanup_uncertain' row to test manager custody semantics
      const missingAllocId = 'alloc_docker_custody';
      db.rawDb.prepare(
        `INSERT INTO compute_allocations(
          id, project_id, requested_by_session_id, driver_id, owner_approval_id,
          ttl_seconds, budget_cap_usd, state, external_instance_ref, ambient_credentials_mounted,
          created_at, expires_at, updated_at
        ) VALUES (?, NULL, NULL, 'docker-pinned', 'apr_owner_valid', 60, 0.01, 'cleanup_uncertain', NULL, 0, ?, ?, ?)`,
      ).run(missingAllocId, new Date(nowMs).toISOString(), new Date(nowMs + 60_000).toISOString(), new Date(nowMs).toISOString());

      // (a) Daemon error -> conclusiveAbsent: false -> manager preserves cleanup_uncertain!
      inspectFailureMode = 'daemon_error';
      const errLookup = await pinnedProvider.findAllocationById(missingAllocId);
      expect(errLookup).toMatchObject({ found: false, conclusiveAbsent: false });
      expect(errLookup.error).toMatch(/Cannot connect/i);
      const stillUncertain1 = await manager.retryUncertainCleanup(missingAllocId);
      expect(stillUncertain1.state).toBe('cleanup_uncertain');

      // (b) Timeout -> conclusiveAbsent: false -> manager preserves cleanup_uncertain!
      inspectFailureMode = 'timeout';
      const timeoutLookup = await pinnedProvider.findAllocationById(missingAllocId);
      expect(timeoutLookup).toMatchObject({ found: false, conclusiveAbsent: false });
      expect(timeoutLookup.error).toMatch(/timed out/i);
      const stillUncertain2 = await manager.retryUncertainCleanup(missingAllocId);
      expect(stillUncertain2.state).toBe('cleanup_uncertain');

      // (c) Ambiguous inspect failure -> conclusiveAbsent: false -> manager preserves cleanup_uncertain!
      inspectFailureMode = 'ambiguous';
      const ambigLookup = await pinnedProvider.findAllocationById(missingAllocId);
      expect(ambigLookup).toMatchObject({ found: false, conclusiveAbsent: false });
      const stillUncertain3 = await manager.retryUncertainCleanup(missingAllocId);
      expect(stillUncertain3.state).toBe('cleanup_uncertain');

      // (d) Reachable local daemon conclusively reports No such container -> conclusiveAbsent: true -> manager settles to 'cleaned'!
      inspectFailureMode = 'none';
      const absentLookup = await pinnedProvider.findAllocationById(missingAllocId);
      expect(absentLookup).toEqual({ found: false, conclusiveAbsent: true });
      const settledClean = await manager.retryUncertainCleanup(missingAllocId);
      expect(settledClean.state).toBe('cleaned');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
