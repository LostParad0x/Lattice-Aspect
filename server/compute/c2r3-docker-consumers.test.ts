import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LatticeDb } from '../db/lattice-db.js';
import {
  ComputeAllocationManager,
  ComputeConsumerBridge,
  createAsyncDockerExecRunner,
  CREATIVE_STUDIO_VALIDATION_SCRIPT,
  DockerComputeProvider,
  FixtureComputeProvider,
  GcpComputeProvider,
  LOCAL_AI_VALIDATION_SCRIPT,
  validateLocalDockerEndpoint,
  validatePinnedImage,
  type ComputeStagedBundleFile,
  type DockerCommandOptions,
  type DockerCommandRunner,
} from './index.js';

const VALID_PINNED_DIGEST =
  'ghcr.io/lattice-aspect/minimal-runner@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ALT_PINNED_DIGEST =
  'ghcr.io/lattice-aspect/minimal-runner@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

interface SimulatedContainer {
  readonly id: string;
  readonly name: string;
  readonly allocationId: string;
  readonly driverId: string;
  readonly labels: Record<string, string>;
  readonly mounts: Array<{ readonly type: string; readonly source: string; readonly destination: string }>;
  state: 'running' | 'exited';
  readonly startedAt: string;
  readonly files: Map<string, Buffer>;
}

interface DockerInvocation {
  readonly binary: string;
  readonly args: readonly string[];
  readonly options?: DockerCommandOptions;
}

function stripDockerGlobalFlags(args: readonly string[]): {
  readonly subArgs: readonly string[];
  readonly host?: string;
  readonly context?: string;
} {
  let idx = 0;
  let host: string | undefined;
  let context: string | undefined;
  while (idx < args.length) {
    if (args[idx] === '--host' && idx + 1 < args.length) {
      host = args[idx + 1];
      idx += 2;
      continue;
    }
    if (args[idx] === '--context' && idx + 1 < args.length) {
      context = args[idx + 1];
      idx += 2;
      continue;
    }
    break;
  }
  return { subArgs: args.slice(idx), ...(host ? { host } : {}), ...(context ? { context } : {}) };
}

function createSimulatedDockerHarness(params: {
  readonly now: () => Date;
  readonly contextEndpoints?: Readonly<Record<string, string>>;
  readonly defaultContextEndpoint?: string;
}) {
  const invocations: DockerInvocation[] = [];
  const containers = new Map<string, SimulatedContainer>();
  const faults = {
    failRm: false,
    leaveContainerPresentAfterRm: false,
    failInspectDaemonError: false,
    tamperAmbientLabel: false,
    injectBadBindMount: '' as string,
  };

  const runner: DockerCommandRunner = async (binary, args, options) => {
    invocations.push({ binary, args, options });
    const { subArgs } = stripDockerGlobalFlags(args);
    const sub = subArgs[0];

    if (sub === 'context' && subArgs[1] === 'inspect') {
      const hasNamedContext = subArgs[2] !== undefined && !subArgs[2].startsWith('-');
      const ctxName = hasNamedContext ? subArgs[2]! : 'default';
      const endpoint = hasNamedContext
        ? params.contextEndpoints?.[ctxName]
        : (params.defaultContextEndpoint ?? params.contextEndpoints?.default ?? 'npipe:////./pipe/docker_engine');
      if (!endpoint) {
        return { exitCode: 1, stdout: '', stderr: `context "${ctxName}" not found` };
      }
      return { exitCode: 0, stdout: `${endpoint}\n`, stderr: '' };
    }

    if (sub === 'version') {
      return { exitCode: 0, stdout: '27.5.1\n', stderr: '' };
    }

    if (sub === 'ps') {
      const filterIdx = subArgs.indexOf('--filter');
      const filterVal = filterIdx >= 0 ? subArgs[filterIdx + 1] ?? '' : '';
      const allocId = filterVal.replace(/^label=lattice\.allocation_id=/, '');
      const matches = [...containers.values()].filter((c) => c.labels['lattice.allocation_id'] === allocId);
      const out = matches.map((c) => `${c.id}\t${c.name}\t${c.state}`).join('\n');
      return { exitCode: 0, stdout: out ? `${out}\n` : '', stderr: '' };
    }

    if (sub === 'run') {
      const nameIdx = subArgs.indexOf('--name');
      const name = nameIdx >= 0 ? subArgs[nameIdx + 1] ?? '' : `lattice-compute-${containers.size + 1}`;
      const labels: Record<string, string> = {};
      const mounts: Array<{ type: string; source: string; destination: string }> = [];
      for (let i = 0; i < subArgs.length; i += 1) {
        if (subArgs[i] === '--label' && i + 1 < subArgs.length) {
          const kv = subArgs[i + 1]!;
          const eq = kv.indexOf('=');
          if (eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        if (subArgs[i] === '-v' && i + 1 < subArgs.length) {
          const spec = subArgs[i + 1]!;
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
      const id = `dockerctr${containers.size + 1}abcdef123456`;
      containers.set(id, {
        id,
        name,
        allocationId: labels['lattice.allocation_id'] ?? '',
        driverId: labels['lattice.compute.driver'] ?? '',
        labels,
        mounts,
        state: 'running',
        startedAt: params.now().toISOString(),
        files: new Map<string, Buffer>(),
      });
      return { exitCode: 0, stdout: `${id}\n`, stderr: '' };
    }

    if (sub === 'inspect') {
      if (faults.failInspectDaemonError) {
        return { exitCode: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' };
      }
      const formatIdx = subArgs.indexOf('--format');
      const format = formatIdx >= 0 ? subArgs[formatIdx + 1] ?? '' : '';
      const ref = subArgs[subArgs.length - 1] ?? '';
      const ctr = containers.get(ref);
      if (!ctr) {
        return { exitCode: 1, stdout: '', stderr: `Error: No such container: ${ref}` };
      }
      if (format === '{{.Id}}') {
        return { exitCode: 0, stdout: `${ctr.id}\n`, stderr: '' };
      }
      if (format.includes('{{.State.Running}}|{{.State.StartedAt}}')) {
        return { exitCode: 0, stdout: `${ctr.state === 'running'}|${ctr.startedAt}\n`, stderr: '' };
      }
      if (format.includes('{{.Id}}|{{.Name}}|{{.State.Status}}')) {
        return {
          exitCode: 0,
          stdout: `${ctr.id}|/${ctr.name}|${ctr.state}|${ctr.labels['lattice.allocation_id'] ?? ''}|${ctr.labels['lattice.compute.driver'] ?? ''}\n`,
          stderr: '',
        };
      }
      if (format.includes('lattice.compute.ambient_credentials_mounted')) {
        const ambientVal = faults.tamperAmbientLabel ? '1' : (ctr.labels['lattice.compute.ambient_credentials_mounted'] ?? '');
        const extraMount = faults.injectBadBindMount ? `bind=${faults.injectBadBindMount}->/mnt/allowlist-0;` : '';
        const mountStr = ctr.mounts.map((m) => `${m.type}=${m.source}->${m.destination};`).join('') + extraMount;
        return { exitCode: 0, stdout: `${ctr.state === 'running'}|${ambientVal}|${mountStr}\n`, stderr: '' };
      }
      return { exitCode: 0, stdout: `${ctr.id}\n`, stderr: '' };
    }

    if (sub === 'exec') {
      // Parse exec flags (-i, -w <dir>, -e K=V) to locate containerRef and container command.
      let idx = 1;
      const execEnv: Record<string, string> = {};
      while (idx < subArgs.length) {
        const tok = subArgs[idx]!;
        if (tok === '-i') {
          idx += 1;
          continue;
        }
        if ((tok === '-w' || tok === '-e') && idx + 1 < subArgs.length) {
          if (tok === '-e') {
            const kv = subArgs[idx + 1]!;
            const eq = kv.indexOf('=');
            if (eq > 0) execEnv[kv.slice(0, eq)] = kv.slice(eq + 1);
          }
          idx += 2;
          continue;
        }
        break;
      }
      const containerRef = subArgs[idx] ?? '';
      const ctr = containers.get(containerRef);
      if (!ctr) {
        return { exitCode: 1, stdout: '', stderr: `Error: No such container: ${containerRef}` };
      }
      const cmdArgs = subArgs.slice(idx + 1);

      // 1) Workspace prep
      if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-c' && (cmdArgs[2] ?? '').includes('rm -rf /workspace/out')) {
        for (const key of [...ctr.files.keys()]) {
          if (key.startsWith('/workspace/out/')) ctr.files.delete(key);
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }

      // 2) Stage file via base64 stdin into /workspace/in/<relPath>
      if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-c' && (cmdArgs[2] ?? '').includes('base64 -d > "$2"')) {
        const targetPath = cmdArgs[5] ?? '';
        const rawStdin = typeof options?.stdin === 'string'
          ? options.stdin
          : Buffer.isBuffer(options?.stdin)
            ? options.stdin.toString('utf8')
            : '';
        const decoded = Buffer.from(rawStdin.replace(/\s+/g, ''), 'base64');
        ctr.files.set(targetPath, decoded);
        return { exitCode: 0, stdout: '', stderr: '' };
      }

      // 3) Enumerate /workspace/out files
      if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-c' && (cmdArgs[2] ?? '').includes('find /workspace/out -type f')) {
        const outPaths = [...ctr.files.keys()].filter((p) => p.startsWith('/workspace/out/')).sort();
        return { exitCode: 0, stdout: outPaths.length > 0 ? `${outPaths.join('\n')}\n` : '', stderr: '' };
      }

      // 4) Read single artifact file via base64
      if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-c' && (cmdArgs[2] ?? '').includes('base64 < "$1"')) {
        const targetPath = cmdArgs[4] ?? '';
        const buf = ctr.files.get(targetPath);
        if (!buf) {
          return { exitCode: 1, stdout: '', stderr: `missing file: ${targetPath}` };
        }
        return { exitCode: 0, stdout: `${buf.toString('base64')}\n`, stderr: '' };
      }

      // 5) Real workload execution (`timeout -k 5 <sec> /bin/sh /workspace/in/...`)
      if (cmdArgs[0] === 'timeout') {
        const scriptCmd = cmdArgs[4] ?? '';
        const scriptPath = cmdArgs[5] ?? '';
        if (scriptCmd === '/bin/sh' && scriptPath === '/workspace/in/creative-studio/run-validation.sh') {
          if (execEnv.LATTICE_AMBIENT_CREDENTIALS_MOUNTED !== '0') {
            return { exitCode: 2, stdout: '', stderr: 'ambient_credentials_mounted != 0' };
          }
          const stagedScript = ctr.files.get(scriptPath);
          const stagedInput = ctr.files.get('/workspace/in/creative-studio/input-manifest.json');
          if (!stagedScript || !stagedInput) {
            return { exitCode: 3, stdout: '', stderr: 'missing staged Creative Studio files' };
          }
          const outputPayload = JSON.stringify({
            schemaVersion: 1,
            consumer: 'creative-studio',
            capabilityScope: 'scoped_validation_workload',
            status: 'validated',
            isStandIn: false,
            ambientCredentialsMounted: 0,
            inputBytes: stagedInput.byteLength,
            completedAt: params.now().toISOString(),
            input: JSON.parse(stagedInput.toString('utf8')),
          }) + '\n';
          ctr.files.set('/workspace/out/creative-manifest.json', Buffer.from(outputPayload, 'utf8'));
          return {
            exitCode: 0,
            stdout: `Creative Studio scoped validation manifest written: /workspace/out/creative-manifest.json (${stagedInput.byteLength} input bytes)\n`,
            stderr: '',
          };
        }
        if (scriptCmd === '/bin/sh' && scriptPath === '/workspace/in/local-ai/run-validation.sh') {
          if (execEnv.LATTICE_AMBIENT_CREDENTIALS_MOUNTED !== '0') {
            return { exitCode: 2, stdout: '', stderr: 'ambient_credentials_mounted != 0' };
          }
          const stagedScript = ctr.files.get(scriptPath);
          const stagedInput = ctr.files.get('/workspace/in/local-ai/input-task.json');
          if (!stagedScript || !stagedInput) {
            return { exitCode: 3, stdout: '', stderr: 'missing staged Local AI files' };
          }
          const outputPayload = JSON.stringify({
            schemaVersion: 1,
            consumer: 'local-ai-cockpit',
            capabilityScope: 'scoped_validation_workload',
            status: 'validated',
            isStandIn: false,
            ambientCredentialsMounted: 0,
            inputBytes: stagedInput.byteLength,
            completedAt: params.now().toISOString(),
            input: JSON.parse(stagedInput.toString('utf8')),
          }) + '\n';
          ctr.files.set('/workspace/out/local-ai-report.json', Buffer.from(outputPayload, 'utf8'));
          return {
            exitCode: 0,
            stdout: `Local AI Cockpit scoped validation report written: /workspace/out/local-ai-report.json (${stagedInput.byteLength} input bytes)\n`,
            stderr: '',
          };
        }
        // Generic custom workload writing /workspace/out/custom-result.json from staged /workspace/in/input.txt
        const stagedCustom = ctr.files.get('/workspace/in/input.txt');
        const outJson = JSON.stringify({
          ok: true,
          operationId: execEnv.LATTICE_OPERATION_ID ?? '',
          stagedInput: stagedCustom ? stagedCustom.toString('utf8') : null,
        });
        ctr.files.set('/workspace/out/custom-result.json', Buffer.from(outJson, 'utf8'));
        return { exitCode: 0, stdout: 'custom-job-ok\n', stderr: '' };
      }

      return { exitCode: 1, stdout: '', stderr: `Unexpected exec args: ${cmdArgs.join(' ')}` };
    }

    if (sub === 'stop') {
      const ref = subArgs[subArgs.length - 1] ?? '';
      const ctr = containers.get(ref);
      if (ctr) ctr.state = 'exited';
      return { exitCode: 0, stdout: `${ref}\n`, stderr: '' };
    }

    if (sub === 'rm') {
      if (faults.failRm) {
        return { exitCode: 1, stdout: '', stderr: 'daemon unavailable during rm' };
      }
      const ref = subArgs[subArgs.length - 1] ?? '';
      if (!faults.leaveContainerPresentAfterRm) {
        containers.delete(ref);
      }
      return { exitCode: 0, stdout: `${ref}\n`, stderr: '' };
    }

    return { exitCode: 1, stdout: '', stderr: `Unexpected docker command: ${subArgs.join(' ')}` };
  };

  return { runner, invocations, containers, faults };
}

describe('Batch C Candidate 1 r3 — C2R-3 Hardened Local Docker Driver & Real Consumer Workload Contracts (0 Real Docker Launches)', () => {
  let tmpDir: string;
  let fakeDockerBinary: string;
  let db: LatticeDb;
  let nowMs: number;
  let manager: ComputeAllocationManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c2r3-docker-'));
    fakeDockerBinary = path.join(tmpDir, process.platform === 'win32' ? 'docker.exe' : 'docker');
    fs.writeFileSync(fakeDockerBinary, '');
    nowMs = Date.parse('2026-12-09T16:30:00.000Z');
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
    vi.restoreAllMocks();
    if (db) {
      try { db.close(); } catch { /* already closed */ }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects :latest and ALL mutable tags while accepting full immutable <repo>@sha256:<64-hex> digests', () => {
    const mutableRefs = [
      'ubuntu:latest',
      'alpine:3.20',
      'ubuntu:24.04',
      'node:22',
      'ghcr.io/lattice-aspect/minimal-runner:v1.0.0',
      'alpine',
      'alpine@sha256:1234',
      `alpine@sha256:${'g'.repeat(64)}`,
      `alpine@sha256:${'A'.repeat(64)}`,
      `ubuntu:latest@sha256:${'a'.repeat(64)}`,
      `--pull=always@sha256:${'a'.repeat(64)}`,
    ];
    for (const ref of mutableRefs) {
      expect(() => validatePinnedImage(ref), `Expected rejection for ${ref}`).toThrow(/refused|Invalid Docker image/i);
    }

    const validRefs = [
      VALID_PINNED_DIGEST,
      `alpine@sha256:${'a'.repeat(64)}`,
      `localhost:5000/lattice/runner@sha256:${'0'.repeat(64)}`,
      `ghcr.io/lattice-aspect/minimal-runner:1.0.0@sha256:${'b'.repeat(64)}`,
    ];
    for (const ref of validRefs) {
      expect(validatePinnedImage(ref)).toBe(ref);
    }
  });

  it('enforces owner-approved local daemon/context ONLY and ignores/refuses ambient DOCKER_HOST=tcp://remote:2375', async () => {
    // Endpoint validator accepts local Windows named pipes and local Unix sockets only
    expect(validateLocalDockerEndpoint('npipe:////./pipe/docker_engine')).toBe('npipe:////./pipe/docker_engine');
    expect(validateLocalDockerEndpoint('npipe:////./pipe/docker_engine_linux')).toBe('npipe:////./pipe/docker_engine_linux');
    expect(validateLocalDockerEndpoint('unix:///var/run/docker.sock')).toBe('unix:///var/run/docker.sock');
    expect(validateLocalDockerEndpoint('unix:///run/docker.sock')).toBe('unix:///run/docker.sock');

    const remoteEndpoints = [
      'tcp://remote:2375',
      'tcp://127.0.0.1:2375',
      'ssh://operator@remote-host',
      'http://127.0.0.1:2375',
      'https://docker.example.com:2376',
      'unix:///tmp/attacker.sock',
      'npipe:////remote-host/pipe/docker_engine',
    ];
    for (const bad of remoteEndpoints) {
      expect(() => validateLocalDockerEndpoint(bad), `Expected refusal for ${bad}`).toThrow(/Refusing|Invalid/i);
      expect(() => new DockerComputeProvider({ dockerBinary: fakeDockerBinary, localDaemonEndpoint: bad }))
        .toThrow(/Refusing|Invalid/i);
    }

    // Direct createAsyncDockerExecRunner refuses remote DOCKER_HOST passed via env or options
    expect(() => createAsyncDockerExecRunner({ localDaemonEndpoint: 'tcp://remote:2375' }))
      .toThrow(/Refusing/i);
    const execRunner = createAsyncDockerExecRunner();
    await expect(
      execRunner(fakeDockerBinary, ['version'], { env: { DOCKER_HOST: 'tcp://remote:2375' } }),
    ).rejects.toThrow(/Refusing/i);

    // Ambient process.env.DOCKER_HOST=tcp://remote:2375 is stripped/ignored by DockerComputeProvider!
    const prevDockerHost = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = 'tcp://remote:2375';
    try {
      const defaultHarness = createSimulatedDockerHarness({ now: () => new Date(nowMs) });
      const defaultProvider = new DockerComputeProvider({
        dockerBinary: fakeDockerBinary,
        runner: defaultHarness.runner,
      });
      const est = await defaultProvider.estimateCostAndAvailability({
        driverId: 'docker-local',
        ttlSeconds: 60,
        budgetCapUsd: 0.01,
      });
      expect(est.available).toBe(true);
      expect(defaultHarness.invocations).toHaveLength(2);
      expect(defaultHarness.invocations[0]!.args.slice(0, 2)).toEqual(['context', 'inspect']);
      expect(defaultHarness.invocations[0]!.options?.env?.DOCKER_HOST).toBeUndefined();
      expect(defaultHarness.invocations[1]!.args.slice(0, 2)).toEqual(['--host', 'npipe:////./pipe/docker_engine']);
      expect(defaultHarness.invocations[1]!.options?.env?.DOCKER_HOST).toBeUndefined();

      // Explicit local Windows named pipe endpoint is accepted and explicitly pinned via --host with ambient env stripped
      const pipeHarness = createSimulatedDockerHarness({ now: () => new Date(nowMs) });
      const pipeProvider = new DockerComputeProvider({
        dockerBinary: fakeDockerBinary,
        localDaemonEndpoint: 'npipe:////./pipe/docker_engine',
        runner: pipeHarness.runner,
      });
      const pipeEst = await pipeProvider.estimateCostAndAvailability({
        driverId: 'docker-local',
        ttlSeconds: 60,
        budgetCapUsd: 0.01,
      });
      expect(pipeEst.available).toBe(true);
      expect(pipeHarness.invocations[0]!.args.slice(0, 2)).toEqual(['--host', 'npipe:////./pipe/docker_engine']);
      expect(pipeHarness.invocations[0]!.options?.env?.DOCKER_HOST).toBeUndefined();

      // Explicit dockerContext is verified via `docker context inspect` and pinned to its local `--host`: local accepted, remote ssh/tcp refused!
      const ctxHarness = createSimulatedDockerHarness({
        now: () => new Date(nowMs),
        contextEndpoints: {
          'desktop-linux': 'npipe:////./pipe/docker_engine',
          'remote-ssh': 'ssh://user@prod-box',
        },
      });
      const localCtxProvider = new DockerComputeProvider({
        dockerBinary: fakeDockerBinary,
        dockerContext: 'desktop-linux',
        runner: ctxHarness.runner,
      });
      const localCtxEst = await localCtxProvider.estimateCostAndAvailability({
        driverId: 'docker-local',
        ttlSeconds: 60,
        budgetCapUsd: 0.01,
      });
      expect(localCtxEst.available).toBe(true);
      expect(ctxHarness.invocations.some((c) => c.args[0] === 'context' && c.args[2] === 'desktop-linux')).toBe(true);
      expect(ctxHarness.invocations.some((c) => c.args[0] === '--host' && c.args[1] === 'npipe:////./pipe/docker_engine')).toBe(true);

      const remoteCtxProvider = new DockerComputeProvider({
        dockerBinary: fakeDockerBinary,
        dockerContext: 'remote-ssh',
        runner: ctxHarness.runner,
      });
      const remoteCtxEst = await remoteCtxProvider.estimateCostAndAvailability({
        driverId: 'docker-local',
        ttlSeconds: 60,
        budgetCapUsd: 0.01,
      });
      expect(remoteCtxEst.available).toBe(false);
      expect(remoteCtxEst.reason).toMatch(/Refusing remote/i);
    } finally {
      if (prevDockerHost === undefined) {
        delete process.env.DOCKER_HOST;
      } else {
        process.env.DOCKER_HOST = prevDockerHost;
      }
    }
  });

  it('enforces --pull=never, --entrypoint /bin/sh PID 1 deadline, --network=none, --cap-drop=ALL, docker rm -f -v + inspect absence, truthful cancelJob, and mount/label re-validation at submitJob', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const harness = createSimulatedDockerHarness({ now: () => new Date(nowMs) });
    const safeWorkDir = path.join(tmpDir, 'safe-work');
    fs.mkdirSync(safeWorkDir, { recursive: true });

    const dockerProvider = new DockerComputeProvider({
      driverId: 'docker-local',
      dockerBinary: fakeDockerBinary,
      localDaemonEndpoint: 'npipe:////./pipe/docker_engine',
      guardRoots: {
        vaultPath: path.join(tmpDir, 'owner-vault'),
        dataDir: path.join(tmpDir, 'app-data'),
      },
      runner: harness.runner,
      now: () => new Date(nowMs),
    });

    await manager.registerProvider(dockerProvider);

    // Rejects mutable tags at provision time before invoking docker run
    await expect(
      dockerProvider.provision('alloc_mut_tag', {
        driverId: 'docker-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 120,
        budgetCapUsd: 0.01,
        spec: { image: 'alpine:3.20' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(harness.invocations.some((c) => stripDockerGlobalFlags(c.args).subArgs[0] === 'run')).toBe(false);

    // Provision with immutable digest through manager
    const preview = await manager.previewLease({
      driverId: 'docker-local',
      ttlSeconds: 120,
      budgetCapUsd: 0.01,
      mountAllowlist: [safeWorkDir],
      spec: { image: VALID_PINNED_DIGEST },
    });
    const alloc = await manager.provisionAllocation(
      {
        driverId: 'docker-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 120,
        budgetCapUsd: 0.01,
        mountAllowlist: [safeWorkDir],
        spec: { image: VALID_PINNED_DIGEST },
        approvalProposalToken: preview.approvalProposalToken,
      },
      { allocationId: 'alloc_c2r3_hardened' },
    );
    expect(alloc.state).toBe('ready');

    const runInv = harness.invocations.find((c) => stripDockerGlobalFlags(c.args).subArgs[0] === 'run')!;
    const runSubArgs = stripDockerGlobalFlags(runInv.args).subArgs;
    expect(runSubArgs).toContain('--pull=never');
    expect(runSubArgs).toContain('--network=none');
    expect(runSubArgs).toContain('--read-only');
    expect(runSubArgs).toContain('--cap-drop=ALL');
    expect(runSubArgs).toContain('--security-opt');
    expect(runSubArgs).toContain('no-new-privileges:true');
    expect(runSubArgs).toContain('/workspace/in:rw,noexec,nosuid,size=256m');
    expect(runSubArgs).toContain('/workspace/out:rw,noexec,nosuid,size=512m');
    expect(runSubArgs).toContain('lattice.compute.ambient_credentials_mounted=0');
    const epIdx = runSubArgs.indexOf('--entrypoint');
    expect(epIdx).toBeGreaterThan(-1);
    expect(runSubArgs[epIdx + 1]).toBe('/bin/sh');
    expect(runSubArgs.slice(-3)).toEqual([
      VALID_PINNED_DIGEST,
      '-c',
      'exec timeout -k 5 120 sleep 120',
    ]);

    // Ownership-verified lookup: returns found=true for owned container, ignores foreign driver container, returns conclusiveAbsent when absent
    harness.containers.set('foreignctr999', {
      id: 'foreignctr999',
      name: 'unrelated-container',
      allocationId: 'alloc_c2r3_hardened',
      driverId: 'other-driver',
      labels: {
        'lattice.allocation_id': 'alloc_c2r3_hardened',
        'lattice.compute.driver': 'other-driver',
      },
      mounts: [],
      state: 'running',
      startedAt: new Date(nowMs).toISOString(),
      files: new Map(),
    });
    const ownedLookup = await dockerProvider.inspectAllocationById('alloc_c2r3_hardened');
    expect(ownedLookup).toMatchObject({
      found: true,
      externalInstanceRef: alloc.externalInstanceRef,
      state: 'running',
      conclusiveAbsent: false,
      allocation: {
        externalInstanceRef: alloc.externalInstanceRef,
        state: 'running',
      },
    });
    harness.containers.delete('foreignctr999');

    const missingLookup = await dockerProvider.inspectAllocationById('alloc_does_not_exist');
    expect(missingLookup).toEqual({ found: false, conclusiveAbsent: true });
    expect(await dockerProvider.findAllocationById('alloc_does_not_exist')).toEqual({ found: false, conclusiveAbsent: true });

    // submitJob re-validates ambient_credentials_mounted=0 and bind mounts at submit time
    const inputText = 'hello-c2r3-staged-payload';
    const stagedFile: ComputeStagedBundleFile = {
      relativePath: 'input.txt',
      sha256: createHash('sha256').update(inputText, 'utf8').digest('hex'),
      sizeBytes: Buffer.byteLength(inputText, 'utf8'),
      contentBase64: Buffer.from(inputText, 'utf8').toString('base64'),
    };

    // Rejects bundle file without inline content (zero implicit host reads)
    await expect(
      dockerProvider.submitJob(alloc.externalInstanceRef!, {
        operationId: 'op_no_inline',
        command: '/bin/sh',
        args: ['-c', 'echo hi'],
        files: [{ relativePath: 'input.txt', sha256: stagedFile.sha256, sizeBytes: stagedFile.sizeBytes }],
        timeoutSeconds: 15,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Rejects tampered container ambient_credentials_mounted label at submitJob time
    harness.faults.tamperAmbientLabel = true;
    await expect(
      dockerProvider.submitJob(alloc.externalInstanceRef!, {
        operationId: 'op_bad_label',
        command: '/bin/sh',
        args: ['-c', 'echo hi'],
        files: [stagedFile],
        timeoutSeconds: 15,
      }),
    ).rejects.toMatchObject({ code: 'AMBIENT_CREDENTIALS_FORBIDDEN' });
    harness.faults.tamperAmbientLabel = false;

    // Rejects unauthorized vault bind mount discovered on inspect at submitJob time
    harness.faults.injectBadBindMount = path.join(tmpDir, 'owner-vault');
    await expect(
      dockerProvider.submitJob(alloc.externalInstanceRef!, {
        operationId: 'op_bad_bind',
        command: '/bin/sh',
        args: ['-c', 'echo hi'],
        files: [stagedFile],
        timeoutSeconds: 15,
      }),
    ).rejects.toMatchObject({ code: 'AMBIENT_CREDENTIALS_FORBIDDEN' });
    harness.faults.injectBadBindMount = '';

    // Valid submitJob stages bundle.files into /workspace/in/ and extracts real SHA-256 artifact from /workspace/out/
    const jobRes = await manager.submitJob(alloc.id, {
      operationId: 'op_stage_verify',
      command: '/bin/sh',
      args: ['-c', 'custom'],
      files: [stagedFile],
      timeoutSeconds: 30,
    });
    expect(jobRes.exitCode).toBe(0);
    const pulled = await manager.pullArtifacts(alloc.id, 'op_stage_verify');
    expect(pulled).toHaveLength(1);
    expect(pulled[0]!.record.relativePath).toBe('custom-result.json');
    expect(JSON.parse(pulled[0]!.bytes.toString('utf8'))).toEqual({
      ok: true,
      operationId: 'op_stage_verify',
      stagedInput: inputText,
    });
    expect(pulled[0]!.record.sha256).toBe(createHash('sha256').update(pulled[0]!.bytes).digest('hex'));

    // Truthful cancelJob stops container and reports allocationReusable: false
    const cancelRes = await dockerProvider.cancelJob(alloc.externalInstanceRef!, 'op_stage_verify', 'Timeout cancel');
    expect(cancelRes).toMatchObject({ cancelled: true, allocationReusable: false });

    // Container exit alone is NEVER treated as destroyed: container is now 'exited', and if still present on inspect after rm -> cleanup_uncertain!
    expect(harness.containers.get(alloc.externalInstanceRef!)?.state).toBe('exited');
    harness.faults.leaveContainerPresentAfterRm = true;
    const stillPresentOutcome = await dockerProvider.destroy(alloc.externalInstanceRef!);
    expect(stillPresentOutcome.outcome).toBe('cleanup_uncertain');
    harness.faults.leaveContainerPresentAfterRm = false;

    // Daemon error on inspect verification after rm -> cleanup_uncertain
    harness.faults.failInspectDaemonError = true;
    const inspectErrOutcome = await dockerProvider.destroy(alloc.externalInstanceRef!);
    expect(inspectErrOutcome.outcome).toBe('cleanup_uncertain');
    harness.faults.failInspectDaemonError = false;

    // docker rm failure -> manager records cleanup_uncertain
    harness.faults.failRm = true;
    const uncertainAlloc = await manager.stopAllocation(alloc.id, 'Owner stop');
    expect(uncertainAlloc.state).toBe('cleanup_uncertain');
    harness.faults.failRm = false;

    // Retry cleanup executes `docker rm -f -v` AND confirms absence via `docker inspect` -> 'cleaned'!
    const cleanedAlloc = await manager.retryUncertainCleanup(alloc.id);
    expect(cleanedAlloc.state).toBe('cleaned');
    expect(harness.containers.size).toBe(0);

    const rmCalls = harness.invocations
      .map((i) => stripDockerGlobalFlags(i.args).subArgs)
      .filter((a) => a[0] === 'rm');
    expect(rmCalls.length).toBeGreaterThan(0);
    expect(rmCalls.every((a) => a.includes('-f') && a.includes('-v'))).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('runs real staged POSIX-sh scoped validation workloads for Creative Studio & Local AI Cockpit through ComputeConsumerBridge + DockerComputeProvider + GCP + Fixture', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const dockerHarness = createSimulatedDockerHarness({ now: () => new Date(nowMs) });

    const fixtureProvider = new FixtureComputeProvider({ driverId: 'fixture-local', now: () => new Date(nowMs) });
    const dockerProvider = new DockerComputeProvider({
      driverId: 'docker-local',
      dockerBinary: fakeDockerBinary,
      localDaemonEndpoint: 'npipe:////./pipe/docker_engine',
      guardRoots: {
        vaultPath: path.join(tmpDir, 'owner-vault'),
        dataDir: path.join(tmpDir, 'app-data'),
      },
      runner: dockerHarness.runner,
      now: () => new Date(nowMs),
    });

    const gcpSubmittedBundles: Array<{ command: string; args: readonly string[]; filePaths: readonly string[] }> = [];
    const gcpVms = new Map<string, { id: string; name: string; labels: Record<string, string>; status: string; creationTimestamp: string }>();
    let gcpVmSeq = 720000000000;
    const gcpProvider = new GcpComputeProvider({
      driverId: 'gcp-compute',
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      tokenProvider: { getAccessToken: () => ({ accessToken: 'ephemeral-token' }) },
      acknowledgeNoGcpHardDollarCap: true,
      transport: async (req) => {
        const parsedUrl = new URL(req.url);
        if (req.method === 'POST' && parsedUrl.pathname.endsWith('/instances')) {
          const body = JSON.parse(req.body ?? '{}') as { name: string; labels: Record<string, string> };
          gcpVmSeq += 1;
          const id = String(gcpVmSeq);
          gcpVms.set(body.name, {
            id,
            name: body.name,
            labels: body.labels,
            status: 'RUNNING',
            creationTimestamp: new Date(nowMs).toISOString(),
          });
          return { status: 200, bodyText: JSON.stringify({ name: `op-c2r3-ins-${id}`, operationType: 'insert',
            clientOperationId: new URL(req.url).searchParams.get('requestId'), targetLink: req.url.split('?')[0] + '/' + body.name,
            status: 'DONE', targetId: id }) };
        }
        if (req.method === 'GET' && parsedUrl.pathname.includes('/instances/')) {
          const name = parsedUrl.pathname.split('/instances/')[1]!;
          const vm = gcpVms.get(name);
          if (!vm) return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
          return { status: 200, bodyText: JSON.stringify(vm) };
        }
        if (req.method === 'DELETE' && parsedUrl.pathname.includes('/instances/')) {
          const name = parsedUrl.pathname.split('/instances/')[1]!;
          gcpVms.delete(name);
          return { status: 200, bodyText: JSON.stringify({ name: 'op-c2r3-del', status: 'DONE' }) };
        }
        return { status: 200, bodyText: JSON.stringify({ status: 'DONE' }) };
      },
      jobExecutor: async (_ref, bundle) => {
        gcpSubmittedBundles.push({
          command: bundle.command,
          args: bundle.args,
          filePaths: bundle.files.map((f) => f.relativePath),
        });
        return { exitCode: 0, summary: `gcp scoped validation ran ${bundle.command}` };
      },
      artifactCollector: async () => {
        const buf = Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            consumer: 'local-ai-cockpit',
            capabilityScope: 'scoped_validation_workload',
            status: 'validated',
            isStandIn: false,
          }),
          'utf8',
        );
        return [
          {
            relativePath: 'local-ai-report.json',
            contentBase64: buf.toString('base64'),
            sha256: createHash('sha256').update(buf).digest('hex'),
            mediaType: 'application/json',
          },
        ];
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
    const studio = bridge.createCreativeStudioConsumer();
    const cockpit = bridge.createLocalAiCockpitConsumer();

    // 1) Docker consumer REQUIRES explicit owner-configured immutable pinned image digest (refuses missing & mutable tags)
    await expect(
      studio.previewGenerationCompute({
        driverId: 'docker-local',
        recipeId: 'z-image-turbo',
        ttlSeconds: 120,
        budgetCapUsd: 0.01,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    await expect(
      cockpit.previewInferenceCompute({
        driverId: 'docker-local',
        modelRef: 'gemma-3-12b-q4',
        image: 'alpine:3.20',
        ttlSeconds: 120,
        budgetCapUsd: 0.01,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // 2) Creative Studio on Docker: normalized spec binds pinned image into single-use approval token; tampering image fails closed
    const studioPreview = await studio.previewGenerationCompute({
      driverId: 'docker-local',
      recipeId: 'z-image-turbo',
      image: VALID_PINNED_DIGEST,
      ttlSeconds: 120,
      budgetCapUsd: 0.01,
    });
    expect(studioPreview.spec).toEqual({
      consumer: 'creative-studio',
      recipeId: 'z-image-turbo',
      image: VALID_PINNED_DIGEST,
    });

    await expect(
      studio.provisionAndRunRecipe({
        operationId: 'op_studio_tamper',
        recipeId: 'z-image-turbo',
        promptSummary: 'Tampered digest attempt',
        driverId: 'docker-local',
        image: ALT_PINNED_DIGEST,
        ttlSeconds: 120,
        budgetCapUsd: 0.01,
        ownerApprovalId: 'apr_owner_valid',
        approvalProposalToken: studioPreview.approvalProposalToken,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

    // Valid Creative Studio run stages input-manifest.json + run-validation.sh, executes /bin/sh, pulls SHA-256 verified creative-manifest.json
    const studioRun = await studio.provisionAndRunRecipe({
      operationId: 'op_studio_c2r3',
      recipeId: 'z-image-turbo',
      promptSummary: 'Sunset skyline over calm water',
      driverId: 'docker-local',
      image: VALID_PINNED_DIGEST,
      ttlSeconds: 120,
      budgetCapUsd: 0.01,
      ownerApprovalId: 'apr_owner_valid',
      approvalProposalToken: studioPreview.approvalProposalToken,
      autoStopAfterRun: true,
    });

    expect(studioRun.allocation.state).toBe('cleaned');
    expect(studioRun.descriptor).toMatchObject({
      consumer: 'creative-studio',
      driverId: 'docker-local',
      providerKind: 'docker_local',
      executionMode: 'docker_local_container',
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      command: '/bin/sh',
      expectedOutputPath: 'creative-manifest.json',
    });
    expect(studioRun.descriptor?.args[0]).toBe('/workspace/in/creative-studio/run-validation.sh');
    expect(studioRun.descriptor?.command).not.toContain('lattice-docker-');
    expect(studioRun.artifacts).toHaveLength(1);
    expect(studioRun.artifacts[0]!.record.relativePath).toBe('creative-manifest.json');
    expect(studioRun.artifacts[0]!.record.sha256).toBe(
      createHash('sha256').update(studioRun.artifacts[0]!.bytes).digest('hex'),
    );
    const studioManifest = JSON.parse(studioRun.artifacts[0]!.bytes.toString('utf8')) as {
      consumer: string;
      capabilityScope: string;
      status: string;
      isStandIn: boolean;
      ambientCredentialsMounted: number;
      input: { recipeId: string; promptSummary: string };
    };
    expect(studioManifest).toMatchObject({
      consumer: 'creative-studio',
      capabilityScope: 'scoped_validation_workload',
      status: 'validated',
      isStandIn: false,
      ambientCredentialsMounted: 0,
      input: {
        recipeId: 'z-image-turbo',
        promptSummary: 'Sunset skyline over calm water',
      },
    });

    // Verify the exact audited script was staged via base64 stdin
    const studioStageCalls = dockerHarness.invocations.filter(
      (i) => i.args.some((a) => a.includes('base64 -d > "$2"')) && i.args.includes('/workspace/in/creative-studio/run-validation.sh'),
    );
    expect(studioStageCalls).toHaveLength(1);
    expect(Buffer.from(String(studioStageCalls[0]!.options?.stdin ?? '').trim(), 'base64').toString('utf8'))
      .toBe(CREATIVE_STUDIO_VALIDATION_SCRIPT);

    // 3) Local AI Cockpit on Docker: stages input-task.json + run-validation.sh, pulls SHA-256 verified local-ai-report.json
    const cockpitPreview = await cockpit.previewInferenceCompute({
      driverId: 'docker-local',
      modelRef: 'gemma-3-12b-q4',
      image: VALID_PINNED_DIGEST,
      ttlSeconds: 180,
      budgetCapUsd: 0.01,
    });
    expect(cockpitPreview.spec).toEqual({
      consumer: 'local-ai-cockpit',
      modelRef: 'gemma-3-12b-q4',
      image: VALID_PINNED_DIGEST,
    });

    const cockpitRun = await cockpit.provisionAndRunInferenceTask({
      operationId: 'op_cockpit_c2r3',
      modelRef: 'gemma-3-12b-q4',
      taskKind: 'benchmark',
      driverId: 'docker-local',
      image: VALID_PINNED_DIGEST,
      ttlSeconds: 180,
      budgetCapUsd: 0.01,
      ownerApprovalId: 'apr_owner_valid',
      approvalProposalToken: cockpitPreview.approvalProposalToken,
      autoStopAfterRun: true,
    });

    expect(cockpitRun.allocation.state).toBe('cleaned');
    expect(cockpitRun.descriptor).toMatchObject({
      consumer: 'local-ai-cockpit',
      driverId: 'docker-local',
      providerKind: 'docker_local',
      executionMode: 'docker_local_container',
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      command: '/bin/sh',
      expectedOutputPath: 'local-ai-report.json',
    });
    expect(cockpitRun.descriptor?.args[0]).toBe('/workspace/in/local-ai/run-validation.sh');
    expect(cockpitRun.artifacts).toHaveLength(1);
    expect(cockpitRun.artifacts[0]!.record.relativePath).toBe('local-ai-report.json');
    expect(cockpitRun.artifacts[0]!.record.sha256).toBe(
      createHash('sha256').update(cockpitRun.artifacts[0]!.bytes).digest('hex'),
    );
    const cockpitReport = JSON.parse(cockpitRun.artifacts[0]!.bytes.toString('utf8')) as {
      consumer: string;
      capabilityScope: string;
      status: string;
      isStandIn: boolean;
      ambientCredentialsMounted: number;
      input: { modelRef: string; taskKind: string };
    };
    expect(cockpitReport).toMatchObject({
      consumer: 'local-ai-cockpit',
      capabilityScope: 'scoped_validation_workload',
      status: 'validated',
      isStandIn: false,
      ambientCredentialsMounted: 0,
      input: {
        modelRef: 'gemma-3-12b-q4',
        taskKind: 'benchmark',
      },
    });
    const cockpitStageCalls = dockerHarness.invocations.filter(
      (i) => i.args.some((a) => a.includes('base64 -d > "$2"')) && i.args.includes('/workspace/in/local-ai/run-validation.sh'),
    );
    expect(cockpitStageCalls).toHaveLength(1);
    expect(Buffer.from(String(cockpitStageCalls[0]!.options?.stdin ?? '').trim(), 'base64').toString('utf8'))
      .toBe(LOCAL_AI_VALIDATION_SCRIPT);

    // 4) GCP consumer uses owner-configured defaultMachineType, refuses disallowed/malformed tiers, and stages real POSIX-sh scoped validation workload
    await expect(
      cockpit.previewInferenceCompute({
        driverId: 'gcp-compute',
        modelRef: 'gemma-3-12b-q4',
        machineType: 'BAD TIER!',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    await expect(
      cockpit.previewInferenceCompute({
        driverId: 'gcp-compute',
        modelRef: 'gemma-3-12b-q4',
        machineType: 'n2-standard-64',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

    const gcpDefaultPreview = await cockpit.previewInferenceCompute({
      driverId: 'gcp-compute',
      modelRef: 'gemma-3-12b-q4',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
    });
    expect(gcpDefaultPreview.spec).toEqual({
      consumer: 'local-ai-cockpit',
      modelRef: 'gemma-3-12b-q4',
      machineType: 'e2-micro',
    });

    const gcpPreview = await cockpit.previewInferenceCompute({
      driverId: 'gcp-compute',
      modelRef: 'gemma-3-12b-q4',
      machineType: 'e2-micro',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
    });
    expect(gcpPreview.spec).toEqual({
      consumer: 'local-ai-cockpit',
      modelRef: 'gemma-3-12b-q4',
      machineType: 'e2-micro',
    });
    const gcpRun = await cockpit.provisionAndRunInferenceTask({
      operationId: 'op_gcp_c2r3',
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
      command: '/bin/sh',
      expectedOutputPath: 'local-ai-report.json',
    });
    expect(gcpRun.descriptor?.command).not.toContain('lattice-gcp-');
    expect(gcpSubmittedBundles).toHaveLength(1);
    expect(gcpSubmittedBundles[0]!.filePaths).toEqual([
      'local-ai/input-task.json',
      'local-ai/run-validation.sh',
    ]);

    // 5) Fixture provider stays explicitly labeled stand-in (NEVER labeled as real inference)
    const fixPreview = await studio.previewGenerationCompute({
      driverId: 'fixture-local',
      recipeId: 'z-image-turbo',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });
    const fixRun = await studio.provisionAndRunRecipe({
      operationId: 'op_fix_c2r3',
      recipeId: 'z-image-turbo',
      promptSummary: 'Stand-in verification',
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
      capabilityScope: 'standin_fixture',
      isStandIn: true,
      billingBasis: 'standin_fixture',
    });
    expect(fixRun.descriptor?.label).toMatch(/Stand-in fixture/i);

    // Zero containers, zero active timers, zero outbound fetch calls
    expect(dockerHarness.containers.size).toBe(0);
    expect(manager.getActiveTimerCount()).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
