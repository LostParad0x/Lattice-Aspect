import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LatticeDb } from '../db/lattice-db.js';
import {
  ComputeAllocationManager,
  ComputeConsumerBridge,
  deriveGcpInstanceName,
  deriveGcpRequestIdUuid,
  DockerComputeProvider,
  FixtureComputeProvider,
  GcpComputeProvider,
  sanitizeGcpLabelValue,
  type DockerCommandRunner,
  type GcpHttpRequest,
  type GcpHttpTransport,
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

describe('Batch C Candidate 1 r2 — R14 Real Docker Local & Sanctioned GCP Compute Engine Drivers (0 Live Launches, 0 Outbound Calls, $0.00 Spend)', () => {
  let tmpDir: string;
  let db: LatticeDb;
  let nowMs: number;
  let manager: ComputeAllocationManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r14-drivers-'));
    nowMs = Date.parse('2026-12-09T06:30:00.000Z');
    db = LatticeDb.open(tmpDir, { now: () => new Date(nowMs) });
    manager = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      vaultPath: path.join(tmpDir, 'owner-vault'),
      dataDir: path.join(tmpDir, 'app-data'),
      budgetMeterIntervalMs: 0,
      jobCancelTimeoutMs: 500,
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

  it('DockerComputeProvider enforces hardened isolation flags, idempotency, real cancelJob/destroy, credential guards, and zero real Docker launches', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const invocations: Array<{ binary: string; args: readonly string[] }> = [];
    const containers = new Map<string, {
      name: string;
      allocationId: string;
      driverId: string;
      labels: Record<string, string>;
      mounts: Array<{ type: string; source: string; destination: string }>;
      state: string;
      startedAt: string;
      outFiles: Map<string, Buffer>;
    }>();
    let failRm = false;

    const fakeDockerBinary = path.join(tmpDir, process.platform === 'win32' ? 'docker.exe' : 'docker');
    fs.writeFileSync(fakeDockerBinary, '');
    const safeWorkDir = path.join(tmpDir, 'safe-work');
    fs.mkdirSync(safeWorkDir, { recursive: true });

    const runner: DockerCommandRunner = async (binary, rawArgs) => {
      invocations.push({ binary, args: rawArgs });
      const args = rawArgs[0] === '--host' ? rawArgs.slice(2) : rawArgs;
      const sub = args[0];
      if (sub === 'context' && args[1] === 'inspect') {
        return { exitCode: 0, stdout: 'npipe:////./pipe/docker_engine\n', stderr: '' };
      }
      if (sub === 'version') {
        return { exitCode: 0, stdout: '27.4.0\n', stderr: '' };
      }
      if (sub === 'ps') {
        const filterIdx = args.indexOf('--filter');
        const filterVal = filterIdx >= 0 ? args[filterIdx + 1] ?? '' : '';
        const allocId = filterVal.replace(/^label=lattice\.allocation_id=/, '');
        const match = [...containers.entries()].find(([, c]) => c.allocationId === allocId);
        if (!match) return { exitCode: 0, stdout: '', stderr: '' };
        return { exitCode: 0, stdout: `${match[0]}\t${match[1].name}\t${match[1].state}\n`, stderr: '' };
      }
      if (sub === 'run') {
        const nameIdx = args.indexOf('--name');
        const name = nameIdx >= 0 ? args[nameIdx + 1] ?? '' : `lattice-compute-${containers.size + 1}`;
        const labels: Record<string, string> = {};
        const mounts: Array<{ type: string; source: string; destination: string }> = [];
        for (let i = 0; i < args.length; i += 1) {
          if (args[i] === '--label' && i + 1 < args.length) {
            const kv = args[i + 1]!;
            const eq = kv.indexOf('=');
            if (eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
          }
          if (args[i] === '-v' && i + 1 < args.length) {
            const spec = args[i + 1]!;
            const lastColon = spec.lastIndexOf(':');
            const withoutMode = lastColon > 2 ? spec.slice(0, lastColon) : spec;
            const destSplit = withoutMode.lastIndexOf(':/');
            if (destSplit > 0) {
              mounts.push({
                type: 'bind',
                source: withoutMode.slice(0, destSplit),
                destination: withoutMode.slice(destSplit + 1),
              });
            }
          }
        }
        const allocId = labels['lattice.allocation_id'] ?? '';
        const driverId = labels['lattice.compute.driver'] ?? 'docker-local';
        const containerId = `dockerctr${containers.size + 1}abcdef123456`;
        containers.set(containerId, {
          name,
          allocationId: allocId,
          driverId,
          labels,
          mounts,
          state: 'running',
          startedAt: new Date(nowMs).toISOString(),
          outFiles: new Map<string, Buffer>(),
        });
        return { exitCode: 0, stdout: `${containerId}\n`, stderr: '' };
      }
      if (sub === 'exec') {
        let idx = 1;
        while (idx < args.length) {
          if (args[idx] === '-i') {
            idx += 1;
            continue;
          }
          if ((args[idx] === '-w' || args[idx] === '-e') && idx + 1 < args.length) {
            idx += 2;
            continue;
          }
          break;
        }
        const containerRef = args[idx] ?? '';
        const c = containers.get(containerRef);
        if (!c) return { exitCode: 1, stdout: '', stderr: 'No such container' };
        const cmdArgs = args.slice(idx + 1);
        const script = cmdArgs[2] ?? '';
        if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-c' && script.includes('rm -rf /workspace/out')) {
          c.outFiles.clear();
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-c' && script.includes('find /workspace/out -type f')) {
          const paths = [...c.outFiles.keys()].sort();
          return { exitCode: 0, stdout: paths.length ? `${paths.join('\n')}\n` : '', stderr: '' };
        }
        if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-c' && script.includes('base64 < "$1"')) {
          const targetPath = cmdArgs[4] ?? '';
          const buf = c.outFiles.get(targetPath);
          if (!buf) return { exitCode: 1, stdout: '', stderr: `missing ${targetPath}` };
          return { exitCode: 0, stdout: `${buf.toString('base64')}\n`, stderr: '' };
        }
        if (cmdArgs[0] === 'timeout') {
          const payload = Buffer.from(JSON.stringify({ ok: true, driver: 'docker-local' }), 'utf8');
          c.outFiles.set('/workspace/out/outputs/docker-report.json', payload);
          return { exitCode: 0, stdout: 'docker-job-ok\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'docker-job-ok\n', stderr: '' };
      }
      if (sub === 'inspect') {
        const formatIdx = args.indexOf('--format');
        const format = formatIdx >= 0 ? args[formatIdx + 1] ?? '' : '';
        const ref = args[args.length - 1]!;
        const c = containers.get(ref);
        if (!c) return { exitCode: 1, stdout: '', stderr: 'No such object' };
        if (format === '{{.Id}}') {
          return { exitCode: 0, stdout: `${ref}\n`, stderr: '' };
        }
        if (format.includes('{{.Id}}|{{.Name}}|{{.State.Status}}')) {
          return {
            exitCode: 0,
            stdout: `${ref}|/${c.name}|${c.state}|${c.allocationId}|${c.driverId}\n`,
            stderr: '',
          };
        }
        if (format.includes('lattice.compute.ambient_credentials_mounted')) {
          const mountStr = c.mounts.map((m) => `${m.type}=${m.source}->${m.destination};`).join('');
          return {
            exitCode: 0,
            stdout: `${c.state === 'running'}|${c.labels['lattice.compute.ambient_credentials_mounted'] ?? '0'}|${mountStr}\n`,
            stderr: '',
          };
        }
        return { exitCode: 0, stdout: `${c.state === 'running'}|${c.startedAt}\n`, stderr: '' };
      }
      if (sub === 'stop') {
        const ref = args[args.length - 1]!;
        const c = containers.get(ref);
        if (c) c.state = 'exited';
        return { exitCode: 0, stdout: `${ref}\n`, stderr: '' };
      }
      if (sub === 'rm') {
        if (failRm) {
          return { exitCode: 1, stdout: '', stderr: 'daemon unavailable during rm' };
        }
        const ref = args[args.length - 1]!;
        containers.delete(ref);
        return { exitCode: 0, stdout: `${ref}\n`, stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: `Unexpected docker command: ${args.join(' ')}` };
    };

    const pinnedDigest = 'ghcr.io/lattice-aspect/minimal-runner@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const dockerProvider = new DockerComputeProvider({
      driverId: 'docker-local',
      dockerBinary: fakeDockerBinary,
      defaultImage: pinnedDigest,
      memoryLimit: '2g',
      cpuLimit: '2',
      pidsLimit: 128,
      guardRoots: {
        vaultPath: path.join(tmpDir, 'owner-vault'),
        dataDir: path.join(tmpDir, 'app-data'),
      },
      runner,
      now: () => new Date(nowMs),
    });

    const caps = await manager.registerProvider(dockerProvider);
    expect(caps).toMatchObject({
      driverId: 'docker-local',
      isStandIn: false,
      providerKind: 'docker_local',
      billingBasis: 'local_host_zero_spend',
      supportsProviderSideHardTtl: true,
      supportsHardBillingCap: true,
      supportsHeadlessColabAuth: false,
    });

    // Rejects mutable :latest image tag
    await expect(
      previewAndProvision(manager, {
        driverId: 'docker-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 60,
        budgetCapUsd: 0.01,
        spec: { image: 'ubuntu:latest' },
      }),
    ).rejects.toMatchObject({ code: 'PROVISION_FAILED' });

    // Rejects forbidden SSH / vault mounts and secret env vars before touching runner
    const countBeforeGuard = invocations.length;
    await expect(
      dockerProvider.provision('alloc_bad_mount', {
        driverId: 'docker-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 60,
        budgetCapUsd: 0.01,
        mountAllowlist: ['~/.ssh'],
      }),
    ).rejects.toMatchObject({ code: 'AMBIENT_CREDENTIALS_FORBIDDEN' });
    await expect(
      dockerProvider.provision('alloc_bad_env', {
        driverId: 'docker-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 60,
        budgetCapUsd: 0.01,
        env: { AWS_SECRET_ACCESS_KEY: 'secret' },
      }),
    ).rejects.toMatchObject({ code: 'AMBIENT_CREDENTIALS_FORBIDDEN' });
    expect(invocations.length).toBe(countBeforeGuard);

    // Valid provision through manager verifies exact hardened docker run CLI arguments
    const alloc = await previewAndProvision(
      manager,
      {
        driverId: 'docker-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 120,
        budgetCapUsd: 0.01,
        mountAllowlist: [safeWorkDir],
        spec: { image: pinnedDigest },
      },
      { allocationId: 'alloc_docker_ok' },
    );
    expect(alloc.state).toBe('ready');

    const runCall = invocations.find((c) => (c.args[0] === '--host' ? c.args[2] : c.args[0]) === 'run')!;
    expect(runCall.binary).toBe(path.resolve(fakeDockerBinary));
    expect(runCall.args.slice(0, 2)).toEqual(['--host', 'npipe:////./pipe/docker_engine']);
    expect(runCall.args).toContain('--pull=never');
    expect(runCall.args).toContain('--entrypoint');
    expect(runCall.args).toContain('/bin/sh');
    expect(runCall.args).toContain(`lattice.allocation_id=${alloc.id}`);
    expect(runCall.args).toContain('--network=none');
    expect(runCall.args).toContain('--memory');
    expect(runCall.args).toContain('2g');
    expect(runCall.args).toContain('--cpus');
    expect(runCall.args).toContain('2');
    expect(runCall.args).toContain('--pids-limit');
    expect(runCall.args).toContain('128');
    expect(runCall.args).toContain('--read-only');
    expect(runCall.args).toContain('--cap-drop=ALL');
    expect(runCall.args).toContain('LATTICE_AMBIENT_CREDENTIALS_MOUNTED=0');
    // Container-side hard TTL watchdog via overridden /bin/sh PID 1 entrypoint
    expect(runCall.args.slice(-3)).toEqual([pinnedDigest, '-c', 'exec timeout -k 5 120 sleep 120']);

    // Idempotent provision with same allocationId reuses existing container (0 duplicates!)
    const idemp = await dockerProvider.provision(alloc.id, {
      driverId: 'docker-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 120,
      budgetCapUsd: 0.01,
      spec: { image: pinnedDigest },
    });
    expect(idemp.externalInstanceRef).toBe(alloc.externalInstanceRef);
    expect(containers.size).toBe(1);

    // Job + SHA-256 verified artifact pull + $0.00 local metering
    const jobRes = await manager.submitJob(alloc.id, {
      operationId: 'op_docker_01',
      command: 'python3',
      args: ['eval.py'],
      files: [],
      timeoutSeconds: 30,
    });
    expect(jobRes.exitCode).toBe(0);
    const pulled = await manager.pullArtifacts(alloc.id, 'op_docker_01');
    expect(pulled).toHaveLength(1);
    expect(pulled[0]!.record.relativePath).toBe('outputs/docker-report.json');

    nowMs += 30_000;
    const meter = await manager.meterAllocation(alloc.id);
    expect(meter.accruedUsd).toBe(0);
    expect(meter.billingBasis).toBe('local_host_zero_spend');
    expect(meter.meterUncertain).toBe(false);

    // Real cancelJob executes `docker stop --time 2 <ref>`
    const cancelRes = await dockerProvider.cancelJob(alloc.externalInstanceRef!, 'op_docker_01', 'Timeout test');
    expect(cancelRes.cancelled).toBe(true);
    expect(invocations.some((c) => (c.args[0] === '--host' ? c.args[2] : c.args[0]) === 'stop' && c.args.includes(alloc.externalInstanceRef!))).toBe(true);

    // Destroy fault -> cleanup_uncertain -> retryUncertainCleanup -> cleaned (0 containers left!)
    failRm = true;
    const uncertain = await manager.stopAllocation(alloc.id, 'Owner Stop');
    expect(uncertain.state).toBe('cleanup_uncertain');

    failRm = false;
    const cleaned = await manager.retryUncertainCleanup(alloc.id);
    expect(cleaned.state).toBe('cleaned');
    expect(containers.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('GcpComputeProvider uses official GCE v1 REST payloads with maxRunDuration DELETE, requestId idempotency, honest billing disclosure, zero ambient credentials, and zero outbound calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Disallows Colab/Cursor driverIds even in constructor
    expect(() => new GcpComputeProvider({ driverId: 'google-colab', projectId: 'lattice-val-01', zone: 'us-central1-a' }))
      .toThrow(/banned|disallowed/i);

    // Fails closed with zero outbound calls when transport or tokenProvider is omitted
    const unconfiguredGcp = new GcpComputeProvider({
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
    });
    const unconfEst = unconfiguredGcp.estimateCostAndAvailability({
      driverId: 'gcp-compute',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
    });
    expect(unconfEst.available).toBe(false);
    await expect(
      unconfiguredGcp.provision('alloc_no_transport', {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Full lifecycle with injectable transport (0 outbound HTTP calls!)
    const requests: GcpHttpRequest[] = [];
    const vms = new Map<string, { id: string; name: string; labels: Record<string, string>; status: string; creationTimestamp: string }>();
    let vmSeq = 730000000000;
    let failDelete500 = false;

    const transport: GcpHttpTransport = async (req) => {
      requests.push(req);
      const parsedUrl = new URL(req.url);
      const pathname = parsedUrl.pathname;

      if (req.method === 'POST' && pathname.endsWith('/instances')) {
        const body = JSON.parse(req.body ?? '{}') as {
          name: string;
          labels: Record<string, string>;
        };
        if (vms.has(body.name)) {
          return { status: 409, bodyText: JSON.stringify({ error: { code: 409, message: 'Already exists' } }) };
        }
        vmSeq += 1;
        const id = String(vmSeq);
        vms.set(body.name, {
          id,
          name: body.name,
          labels: body.labels,
          status: 'RUNNING',
          creationTimestamp: new Date(nowMs).toISOString(),
        });
        return { status: 200, bodyText: JSON.stringify({ name: `op-insert-${id}`, operationType: 'insert',
          clientOperationId: new URL(req.url).searchParams.get('requestId'), targetLink: req.url.split('?')[0] + '/' + body.name,
          status: 'DONE', targetId: id }) };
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
        if (vm) vm.status = 'TERMINATED';
        return { status: 200, bodyText: JSON.stringify({ name: 'op-stop-1', status: 'DONE' }) };
      }

      if (req.method === 'DELETE' && pathname.includes('/instances/')) {
        if (failDelete500) {
          return { status: 503, bodyText: 'Transient GCE API 503' };
        }
        const name = pathname.split('/instances/')[1]!;
        if (!vms.has(name)) {
          return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
        }
        vms.delete(name);
        return { status: 200, bodyText: JSON.stringify({ name: 'op-del-1', status: 'DONE' }) };
      }

      return { status: 404, bodyText: 'not found' };
    };

    const gcpProvider = new GcpComputeProvider({
      driverId: 'gcp-compute',
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      defaultMachineType: 'e2-micro',
      allowedMachineTypes: ['e2-micro', 'e2-small'],
      tokenProvider: {
        getAccessToken: () => ({ accessToken: 'ephemeral-test-token-do-not-log', expiresAtMs: nowMs + 600_000 }),
      },
      transport,
      acknowledgeNoGcpHardDollarCap: true,
      jobExecutor: async (_ref, bundle) => ({
        exitCode: 0,
        summary: `GCE job ${bundle.operationId} ran cleanly`,
      }),
      artifactCollector: async () => {
        const buf = Buffer.from(JSON.stringify({ gce: true }), 'utf8');
        return [
          {
            relativePath: 'reports/gcp-eval.json',
            contentBase64: buf.toString('base64'),
            sha256: createHash('sha256').update(buf).digest('hex'),
            mediaType: 'application/json',
          },
        ];
      },
      now: () => new Date(nowMs),
    });

    const caps = await manager.registerProvider(gcpProvider);
    expect(caps).toMatchObject({
      driverId: 'gcp-compute',
      isStandIn: false,
      providerKind: 'gcp_cloud',
      billingBasis: 'estimated_rate_with_hard_duration_cap',
      supportsProviderSideHardTtl: true,
      supportsHardBillingCap: false,
      supportsHeadlessColabAuth: false,
    });

    // Rejects unallowlisted huge machine types and rejects local host mounts
    await expect(
      gcpProvider.provision('alloc_bad_tier', {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
        spec: { machineType: 'a2-highgpu-8g' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const safeLocalDir = path.join(tmpDir, 'local-only-dir');
    fs.mkdirSync(safeLocalDir, { recursive: true });
    await expect(
      gcpProvider.provision('alloc_bad_host_mount', {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
        mountAllowlist: [safeLocalDir],
      }),
    ).rejects.toMatchObject({ code: 'AMBIENT_CREDENTIALS_FORBIDDEN' });

    // Provision e2-micro via manager
    const allocId = 'alloc_gcp_val_01';
    const alloc = await previewAndProvision(
      manager,
      {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
        spec: { machineType: 'e2-micro' },
      },
      { allocationId: allocId },
    );

    const expectedVmName = deriveGcpInstanceName(allocId);
    expect(alloc.externalInstanceRef).toBe(`projects/lattice-val-01/zones/us-central1-a/instances/${expectedVmName}`);

    const insertReq = requests.find((r) => r.method === 'POST' && r.url.includes('/instances?'))!;
    expect(insertReq.url).toContain('compute.googleapis.com/compute/v1/projects/lattice-val-01/zones/us-central1-a/instances');
    const insertUrl = new URL(insertReq.url);
    expect(insertUrl.searchParams.get('requestId')).toBe(
      deriveGcpRequestIdUuid(`gcp-provision:lattice-val-01:us-central1-a:${allocId}`),
    );
    expect(insertReq.headers.authorization).toBe('Bearer ephemeral-test-token-do-not-log');

    const insertBody = JSON.parse(insertReq.body ?? '{}') as {
      machineType: string;
      labels: Record<string, string>;
      scheduling: { maxRunDuration: { seconds: string }; instanceTerminationAction: string; automaticRestart: boolean };
      serviceAccounts: unknown[];
      disks: Array<{ autoDelete: boolean }>;
      metadata: { items: Array<{ key: string; value: string }> };
    };
    expect(insertBody.machineType).toBe('zones/us-central1-a/machineTypes/e2-micro');
    expect(insertBody.labels['lattice-allocation-id']).toBe(sanitizeGcpLabelValue(allocId));
    expect(insertBody.labels['lattice-ambient-credentials-mounted']).toBe('0');
    expect(insertBody.scheduling).toMatchObject({
      maxRunDuration: { seconds: '300' },
      instanceTerminationAction: 'DELETE',
      automaticRestart: false,
    });
    expect(insertBody.serviceAccounts).toEqual([]);
    expect(insertBody.disks[0]?.autoDelete).toBe(true);
    expect(insertBody.metadata.items).toContainEqual({ key: 'block-project-ssh-keys', value: 'true' });

    // Idempotent 409 handling returns existing VM via findAllocationById (0 duplicates!)
    const dupRes = await gcpProvider.provision(allocId, {
      driverId: 'gcp-compute',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
      spec: { machineType: 'e2-micro' },
    });
    expect(dupRes.externalInstanceRef).toBe(alloc.externalInstanceRef);
    expect(vms.size).toBe(1);

    // Submit job, pull verified artifacts, meter estimated cost
    const jobRes = await manager.submitJob(alloc.id, {
      operationId: 'op_gcp_01',
      command: 'python3',
      args: ['smoke.py'],
      files: [{ relativePath: 'smoke.py', sha256: sha256Of('print(1)'), sizeBytes: 8 }],
      timeoutSeconds: 30,
    });
    expect(jobRes.exitCode).toBe(0);
    const pulled = await manager.pullArtifacts(alloc.id, 'op_gcp_01');
    expect(pulled).toHaveLength(1);
    expect(pulled[0]!.record.relativePath).toBe('reports/gcp-eval.json');

    nowMs += 180_000;
    const meter = await manager.meterAllocation(alloc.id);
    expect(meter.billingBasis).toBe('estimated_rate_with_hard_duration_cap');
    expect(meter.accruedUsd).toBeGreaterThan(0);

    // Real cancelJob issues GCE instances.stop (not reusable because instances.stop clears maxRunDuration)
    const cancelRes = await gcpProvider.cancelJob(alloc.externalInstanceRef!, 'op_gcp_01', 'Cancel test');
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.allocationReusable).toBe(false);

    // Transient 503 on delete -> cleanup_uncertain -> retryUncertainCleanup -> cleaned (0 VMs remaining!)
    failDelete500 = true;
    const unc = await manager.stopAllocation(alloc.id, 'Owner Stop');
    expect(unc.state).toBe('cleanup_uncertain');

    failDelete500 = false;
    const cleaned = await manager.retryUncertainCleanup(alloc.id);
    expect(cleaned.state).toBe('cleaned');
    expect(vms.size).toBe(0);

    // Deleting an already-absent VM (404) is idempotently confirmed 'destroyed'
    const idempDestroy = await gcpProvider.destroy(alloc.externalInstanceRef!);
    expect(idempDestroy.outcome).toBe('destroyed');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ComputeConsumerBridge emits truthful job descriptors distinguishing fixture vs docker_local vs gcp_cloud drivers', async () => {
    const fixtureProvider = new FixtureComputeProvider({ driverId: 'fixture-local', now: () => new Date(nowMs) });
    const fakeDockerBin = path.join(tmpDir, process.platform === 'win32' ? 'docker.exe' : 'docker');
    fs.writeFileSync(fakeDockerBin, '');

    const consumerPinnedDigest = 'ghcr.io/lattice-aspect/minimal@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const consumerOutFiles = new Map<string, Buffer>();
    let consumerCtrAlive = false;
    const dockerProvider = new DockerComputeProvider({
      driverId: 'docker-local',
      dockerBinary: fakeDockerBin,
      defaultImage: consumerPinnedDigest,
      runner: async (_bin, rawArgs) => {
        const args = rawArgs[0] === '--host' ? rawArgs.slice(2) : rawArgs;
        if (args[0] === 'context' && args[1] === 'inspect') return { exitCode: 0, stdout: 'npipe:////./pipe/docker_engine\n', stderr: '' };
        if (args[0] === 'version') return { exitCode: 0, stdout: '27.4.0\n', stderr: '' };
        if (args[0] === 'ps') return { exitCode: 0, stdout: '', stderr: '' };
        if (args[0] === 'run') {
          consumerCtrAlive = true;
          return { exitCode: 0, stdout: 'ctr_consumer_1\n', stderr: '' };
        }
        if (args[0] === 'rm') {
          consumerCtrAlive = false;
          return { exitCode: 0, stdout: 'ctr_consumer_1\n', stderr: '' };
        }
        if (args[0] === 'inspect') {
          const fmtIdx = args.indexOf('--format');
          const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] ?? '' : '';
          if (!consumerCtrAlive) return { exitCode: 1, stdout: '', stderr: 'No such container' };
          if (fmt === '{{.Id}}') return { exitCode: 0, stdout: 'ctr_consumer_1\n', stderr: '' };
          if (fmt.includes('lattice.compute.ambient_credentials_mounted')) return { exitCode: 0, stdout: 'true|0|\n', stderr: '' };
          return { exitCode: 0, stdout: `true|${new Date(nowMs).toISOString()}\n`, stderr: '' };
        }
        if (args[0] === 'exec') {
          const script = args.find((a) => a.includes('find /workspace/out') || a.includes('base64 < "$1"') || a.includes('rm -rf /workspace/out')) ?? '';
          if (script.includes('rm -rf /workspace/out')) {
            consumerOutFiles.clear();
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (script.includes('find /workspace/out')) {
            return { exitCode: 0, stdout: [...consumerOutFiles.keys()].sort().join('\n') + '\n', stderr: '' };
          }
          if (script.includes('base64 < "$1"')) {
            const target = args[args.length - 1] ?? '';
            const buf = consumerOutFiles.get(target);
            if (!buf) return { exitCode: 1, stdout: '', stderr: 'missing' };
            return { exitCode: 0, stdout: `${buf.toString('base64')}\n`, stderr: '' };
          }
          if (args.includes('timeout')) {
            consumerOutFiles.set('/workspace/out/creative-manifest.json', Buffer.from('{"ok":true,"status":"validated"}', 'utf8'));
            return { exitCode: 0, stdout: 'Creative Studio scoped validation manifest written\n', stderr: '' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
      now: () => new Date(nowMs),
    });

    const consumerVms = new Map<string, { id: string; name: string; labels: Record<string, string>; status: string; creationTimestamp: string }>();
    let consumerVmSeq = 731000000000;
    const gcpProvider = new GcpComputeProvider({
      driverId: 'gcp-compute',
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-test' }) },
      acknowledgeNoGcpHardDollarCap: true,
      transport: async (req) => {
        const parsedUrl = new URL(req.url);
        if (req.method === 'POST' && parsedUrl.pathname.endsWith('/instances')) {
          const body = JSON.parse(req.body ?? '{}') as { name: string; labels: Record<string, string> };
          consumerVmSeq += 1;
          const id = String(consumerVmSeq);
          consumerVms.set(body.name, {
            id,
            name: body.name,
            labels: body.labels,
            status: 'RUNNING',
            creationTimestamp: new Date(nowMs).toISOString(),
          });
          return { status: 200, bodyText: JSON.stringify({ name: `op-cons-ins-${id}`, operationType: 'insert',
            clientOperationId: new URL(req.url).searchParams.get('requestId'), targetLink: req.url.split('?')[0] + '/' + body.name,
            status: 'DONE', targetId: id }) };
        }
        if (req.method === 'GET' && parsedUrl.pathname.includes('/instances/')) {
          const name = parsedUrl.pathname.split('/instances/')[1]!;
          const vm = consumerVms.get(name);
          if (!vm) return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
          return { status: 200, bodyText: JSON.stringify(vm) };
        }
        if (req.method === 'DELETE' && parsedUrl.pathname.includes('/instances/')) {
          const name = parsedUrl.pathname.split('/instances/')[1]!;
          consumerVms.delete(name);
          return { status: 200, bodyText: JSON.stringify({ name: 'op-cons-del', status: 'DONE' }) };
        }
        return { status: 200, bodyText: JSON.stringify({ status: 'DONE' }) };
      },
      jobExecutor: async (_ref, bundle) => ({ exitCode: 0, summary: `ran ${bundle.command}` }),
      artifactCollector: async () => {
        const buf = Buffer.from('{"gcp":true,"status":"validated"}', 'utf8');
        return [{ relativePath: 'local-ai-report.json', contentBase64: buf.toString('base64'), sha256: createHash('sha256').update(buf).digest('hex'), mediaType: 'application/json' }];
      },
      now: () => new Date(nowMs),
    });

    await manager.registerProvider(fixtureProvider);
    await manager.registerProvider(dockerProvider);
    await manager.registerProvider(gcpProvider);

    const bridge = new ComputeConsumerBridge({
      enabled: () => true,
      getManager: () => manager,
    });

    const picker = await bridge.listComputeOptions('creative-studio');
    expect(picker.find((o) => o.driverId === 'fixture-local')).toMatchObject({
      isStandIn: true,
      providerKind: 'fixture',
      billingBasis: 'standin_fixture',
    });
    expect(picker.find((o) => o.driverId === 'docker-local')).toMatchObject({
      isStandIn: false,
      providerKind: 'docker_local',
      billingBasis: 'local_host_zero_spend',
      supportsProviderSideHardTtl: true,
      supportsHardBillingCap: true,
    });
    expect(picker.find((o) => o.driverId === 'gcp-compute')).toMatchObject({
      isStandIn: false,
      providerKind: 'gcp_cloud',
      billingBasis: 'estimated_rate_with_hard_duration_cap',
      supportsProviderSideHardTtl: true,
      supportsHardBillingCap: false,
    });

    const studio = bridge.createCreativeStudioConsumer();
    const cockpit = bridge.createLocalAiCockpitConsumer();

    // 1. Stand-in fixture descriptor
    const fixPreview = await studio.previewGenerationCompute({
      driverId: 'fixture-local',
      recipeId: 'z-image-turbo',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });
    const fixRun = await studio.provisionAndRunRecipe({
      operationId: 'op_cons_fix',
      recipeId: 'z-image-turbo',
      promptSummary: 'Fixture test',
      driverId: 'fixture-local',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
      ownerApprovalId: 'apr_owner_valid',
      approvalProposalToken: fixPreview.approvalProposalToken,
      autoStopAfterRun: true,
    });
    expect(fixRun.descriptor).toMatchObject({
      providerKind: 'fixture',
      executionMode: 'standin_fixture',
      isStandIn: true,
      command: 'lattice-studio-runner',
    });

    // 2. Real Docker local descriptor (requires explicit pinned @sha256 digest and runs audited POSIX-sh validation workload)
    const docPreview = await studio.previewGenerationCompute({
      driverId: 'docker-local',
      recipeId: 'z-image-turbo',
      image: consumerPinnedDigest,
      ttlSeconds: 120,
      budgetCapUsd: 0.01,
    });
    const docRun = await studio.provisionAndRunRecipe({
      operationId: 'op_cons_doc',
      recipeId: 'z-image-turbo',
      promptSummary: 'Docker test',
      driverId: 'docker-local',
      image: consumerPinnedDigest,
      ttlSeconds: 120,
      budgetCapUsd: 0.01,
      ownerApprovalId: 'apr_owner_valid',
      approvalProposalToken: docPreview.approvalProposalToken,
      autoStopAfterRun: true,
    });
    expect(docRun.descriptor).toMatchObject({
      providerKind: 'docker_local',
      executionMode: 'docker_local_container',
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      billingBasis: 'local_host_zero_spend',
      command: '/bin/sh',
      expectedOutputPath: 'creative-manifest.json',
    });
    expect(docRun.descriptor?.args[0]).toBe('/workspace/in/creative-studio/run-validation.sh');

    // 3. Sanctioned GCP Compute Engine descriptor (Local AI Cockpit, requires explicit machineType/workloadTarget)
    const gcpPreview = await cockpit.previewInferenceCompute({
      driverId: 'gcp-compute',
      modelRef: 'gemma-3-12b-q4',
      machineType: 'e2-micro',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
    });
    const gcpRun = await cockpit.provisionAndRunInferenceTask({
      operationId: 'op_cons_gcp',
      modelRef: 'gemma-3-12b-q4',
      taskKind: 'eval',
      driverId: 'gcp-compute',
      machineType: 'e2-micro',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
      ownerApprovalId: 'apr_owner_valid',
      approvalProposalToken: gcpPreview.approvalProposalToken,
      autoStopAfterRun: true,
    });
    expect(gcpRun.descriptor).toMatchObject({
      providerKind: 'gcp_cloud',
      executionMode: 'gcp_compute_engine',
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      billingBasis: 'estimated_rate_with_hard_duration_cap',
      command: '/bin/sh',
      expectedOutputPath: 'local-ai-report.json',
    });
    expect(gcpRun.descriptor?.args[0]).toBe('/workspace/in/local-ai/run-validation.sh');
  });
});
