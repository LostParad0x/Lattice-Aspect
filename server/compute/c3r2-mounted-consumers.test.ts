import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import { pageCookieName } from '../lib/page-key.js';
import { RECIPES } from '../../shared/local-media-recipes.js';
import {
  DockerComputeProvider,
  GcpComputeProvider,
  type DockerCommandOptions,
  type DockerCommandResult,
  type DockerCommandRunner,
  type GcpComputeProviderOptions,
  type GcpHttpRequest,
  type GcpHttpResponse,
  type GcpScopedJobChannel,
} from './index.js';

const OWNER_PINNED_DIGEST = 'ghcr.io/lattice-aspect/validation@sha256:1111111111111111111111111111111111111111111111111111111111111111';
const ALT_UNAPPROVED_DIGEST = 'ghcr.io/evil/override@sha256:2222222222222222222222222222222222222222222222222222222222222222';
const SECOND_APPROVED_DIGEST = 'ghcr.io/lattice-aspect/validation-alt@sha256:3333333333333333333333333333333333333333333333333333333333333333';

function postHeadersFor(ctx: AppContext) {
  return {
    cookie: `${pageCookieName(4871)}=${ctx.page.key}`,
    'x-agentic-os-approval': ctx.orchestration.approvalToken,
    origin: 'http://127.0.0.1:4871',
    'content-type': 'application/json',
  };
}

function readHeadersFor(ctx: AppContext) {
  return {
    cookie: `${pageCookieName(4871)}=${ctx.page.key}`,
  };
}

interface SimulatedContainer {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  readonly labels: Record<string, string>;
  running: boolean;
  /** When the stand-in started it: the run's own clock, so the budget check sees a fresh container on any day. */
  readonly startedAt: string;
  readonly stagedFiles: Map<string, Buffer>;
  readonly outFiles: Map<string, Buffer>;
}

function createSimulatedDockerRunner(options?: {
  readonly outputMode?: 'valid' | 'missing' | 'malformed';
}): {
  readonly runner: DockerCommandRunner;
  readonly containers: Map<string, SimulatedContainer>;
  readonly runImages: string[];
} {
  const containers = new Map<string, SimulatedContainer>();
  const runImages: string[] = [];
  let seq = 0;

  const findContainer = (ref: string): SimulatedContainer | undefined => {
    for (const c of containers.values()) {
      if (c.id === ref || c.name === ref) return c;
    }
    return undefined;
  };

  const stripHostFlags = (args: readonly string[]): readonly string[] => {
    let idx = 0;
    while (idx < args.length && (args[idx] === '--host' || args[idx] === '--context')) {
      idx += 2;
    }
    return args.slice(idx);
  };

  const runner: DockerCommandRunner = async (
    _binary: string,
    rawArgs: readonly string[],
    cmdOpts?: DockerCommandOptions,
  ): Promise<DockerCommandResult> => {
    const args = stripHostFlags(rawArgs);
    const sub = args[0];

    if (sub === 'version') {
      return { exitCode: 0, stdout: '27.4.0\n', stderr: '' };
    }
    if (sub === 'context' && args[1] === 'inspect') {
      return { exitCode: 0, stdout: 'npipe:////./pipe/docker_engine\n', stderr: '' };
    }
    if (sub === 'ps') {
      const filterIdx = args.indexOf('--filter');
      const filterVal = filterIdx >= 0 ? args[filterIdx + 1] ?? '' : '';
      const allocId = filterVal.startsWith('label=lattice.allocation_id=')
        ? filterVal.slice('label=lattice.allocation_id='.length)
        : undefined;
      const lines: string[] = [];
      for (const c of containers.values()) {
        if (!allocId || c.labels['lattice.allocation_id'] === allocId) {
          lines.push(`${c.id}\t${c.name}\t${c.running ? 'running' : 'exited'}`);
        }
      }
      return { exitCode: 0, stdout: lines.length ? `${lines.join('\n')}\n` : '', stderr: '' };
    }
    if (sub === 'run') {
      seq += 1;
      const id = `ctr_c3r2_${String(seq).padStart(4, '0')}`;
      const nameIdx = args.indexOf('--name');
      const name = nameIdx >= 0 ? args[nameIdx + 1]! : `lattice-compute-${seq}`;
      const labels: Record<string, string> = {};
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '--label' && args[i + 1]) {
          const kv = args[i + 1]!;
          const eq = kv.indexOf('=');
          if (eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      }
      const shIdx = args.indexOf('-c');
      const image = shIdx > 0 ? args[shIdx - 1]! : '';
      runImages.push(image);
      containers.set(id, {
        id,
        name,
        image,
        labels,
        running: true,
        startedAt: new Date().toISOString(),
        stagedFiles: new Map(),
        outFiles: new Map(),
      });
      return { exitCode: 0, stdout: `${id}\n`, stderr: '' };
    }
    if (sub === 'inspect') {
      const ref = args[args.length - 1] ?? '';
      const c = findContainer(ref);
      if (!c) return { exitCode: 1, stdout: '', stderr: `Error: No such container: ${ref}` };
      const fmtIdx = args.indexOf('--format');
      const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] ?? '' : '';
      if (fmt === '{{.Id}}') return { exitCode: 0, stdout: `${c.id}\n`, stderr: '' };
      if (fmt.includes('lattice.compute.ambient_credentials_mounted')) {
        return { exitCode: 0, stdout: `${c.running ? 'true' : 'false'}|${c.labels['lattice.compute.ambient_credentials_mounted'] ?? '0'}|\n`, stderr: '' };
      }
      if (fmt.includes('lattice.compute.driver')) {
        return {
          exitCode: 0,
          stdout: `${c.id}|/${c.name}|${c.running ? 'running' : 'exited'}|${c.labels['lattice.allocation_id'] ?? ''}|${c.labels['lattice.compute.driver'] ?? ''}\n`,
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: `${c.running ? 'true' : 'false'}|${c.startedAt}\n`, stderr: '' };
    }
    if (sub === 'exec') {
      const c = [...containers.values()].find((item) => args.includes(item.id) || args.includes(item.name));
      if (!c) return { exitCode: 1, stdout: '', stderr: 'No such container' };
      const script = args.find(
        (a) => a.includes('rm -rf /workspace/out') || a.includes('base64 -d > "$2"') || a.includes('find /workspace/out') || a.includes('base64 < "$1"'),
      ) ?? '';
      if (script.includes('rm -rf /workspace/out')) {
        c.outFiles.clear();
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (script.includes('base64 -d > "$2"')) {
        const targetPath = args[args.length - 1] ?? '';
        const b64 = String(cmdOpts?.stdin ?? '').trim();
        c.stagedFiles.set(targetPath, Buffer.from(b64, 'base64'));
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (script.includes('find /workspace/out')) {
        const paths = [...c.outFiles.keys()].sort();
        return { exitCode: 0, stdout: paths.length ? `${paths.join('\n')}\n` : '', stderr: '' };
      }
      if (script.includes('base64 < "$1"')) {
        const target = args[args.length - 1] ?? '';
        const buf = c.outFiles.get(target);
        if (!buf) return { exitCode: 1, stdout: '', stderr: `Missing ${target}` };
        return { exitCode: 0, stdout: `${buf.toString('base64')}\n`, stderr: '' };
      }
      if (args.includes('timeout')) {
        const isStudio = args.some((a) => a.includes('/workspace/in/creative-studio/run-validation.sh'));
        const isLocalAi = args.some((a) => a.includes('/workspace/in/local-ai/run-validation.sh'));
        const mode = options?.outputMode ?? 'valid';
        if (mode === 'missing') {
          return { exitCode: 0, stdout: 'Exited 0 without writing expected output\n', stderr: '' };
        }
        if (isStudio) {
          if (mode === 'malformed') {
            c.outFiles.set('/workspace/out/creative-manifest.json', Buffer.from('{malformed-json', 'utf8'));
          } else {
            const inputRaw = c.stagedFiles.get('/workspace/in/creative-studio/input-manifest.json')?.toString('utf8') ?? '{}';
            const payload = JSON.stringify({
              schemaVersion: 1,
              consumer: 'creative-studio',
              capabilityScope: 'scoped_validation_workload',
              status: 'validated',
              isStandIn: false,
              ambientCredentialsMounted: 0,
              input: JSON.parse(inputRaw),
            });
            c.outFiles.set('/workspace/out/creative-manifest.json', Buffer.from(payload, 'utf8'));
          }
          return { exitCode: 0, stdout: 'Creative Studio scoped validation manifest written\n', stderr: '' };
        }
        if (isLocalAi) {
          if (mode === 'malformed') {
            c.outFiles.set('/workspace/out/local-ai-report.json', Buffer.from('not-json!!!', 'utf8'));
          } else {
            const inputRaw = c.stagedFiles.get('/workspace/in/local-ai/input-task.json')?.toString('utf8') ?? '{}';
            const payload = JSON.stringify({
              schemaVersion: 1,
              consumer: 'local-ai-cockpit',
              capabilityScope: 'scoped_validation_workload',
              status: 'validated',
              isStandIn: false,
              ambientCredentialsMounted: 0,
              input: JSON.parse(inputRaw),
            });
            c.outFiles.set('/workspace/out/local-ai-report.json', Buffer.from(payload, 'utf8'));
          }
          return { exitCode: 0, stdout: 'Local AI Cockpit scoped validation report written\n', stderr: '' };
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (sub === 'stop') {
      const ref = args[args.length - 1] ?? '';
      const c = findContainer(ref);
      if (c) c.running = false;
      return { exitCode: 0, stdout: `${ref}\n`, stderr: '' };
    }
    if (sub === 'rm') {
      const ref = args[args.length - 1] ?? '';
      const c = findContainer(ref);
      if (c) containers.delete(c.id);
      return { exitCode: 0, stdout: `${ref}\n`, stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  return { runner, containers, runImages };
}

function createSimulatedGcpHarness(options?: {
  readonly outputMode?: 'valid' | 'missing' | 'malformed';
}) {
  const vms = new Map<string, {
    readonly id: string;
    readonly name: string;
    readonly zone: string;
    readonly selfLink: string;
    readonly machineType: string;
    readonly labels: Record<string, string>;
    readonly status: string;
    readonly creationTimestamp: string;
  }>();
  const createdMachineTypes: string[] = [];
  const artifactsByOp = new Map<string, readonly { relativePath: string; contentBase64: string; sha256: string; mediaType: string }[]>();
  let vmSeq = 1000;

  const transport = async (req: GcpHttpRequest): Promise<GcpHttpResponse> => {
    const parsed = new URL(req.url);
    if (req.method === 'POST' && parsed.pathname.endsWith('/instances')) {
      const body = JSON.parse(req.body ?? '{}') as {
        name: string;
        machineType: string;
        labels: Record<string, string>;
      };
      vmSeq += 1;
      createdMachineTypes.push(body.machineType);
      vms.set(body.name, {
        id: String(vmSeq),
        name: body.name,
        zone: 'projects/lattice-val-01/zones/us-central1-a',
        selfLink: `https://compute.googleapis.com/compute/v1/projects/lattice-val-01/zones/us-central1-a/instances/${body.name}`,
        machineType: body.machineType,
        labels: body.labels,
        status: 'RUNNING',
        // created now, as GCE reports it: a fixed date fell outside the 24 h budget cap once the day rolled over
        creationTimestamp: new Date().toISOString(),
      });
      return { status: 200, bodyText: JSON.stringify({ name: `op-ins-${vmSeq}`, operationType: 'insert',
        clientOperationId: new URL(req.url).searchParams.get('requestId'), targetLink: req.url.split('?')[0] + '/' + body.name,
        status: 'DONE', targetId: String(vmSeq) }) };
    }
    if (req.method === 'GET' && parsed.pathname.includes('/instances/')) {
      const name = parsed.pathname.split('/instances/')[1]!;
      const vm = vms.get(name);
      if (!vm) return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
      return { status: 200, bodyText: JSON.stringify(vm) };
    }
    if (req.method === 'DELETE' && parsed.pathname.includes('/instances/')) {
      const name = parsed.pathname.split('/instances/')[1]!;
      vms.delete(name);
      return { status: 200, bodyText: JSON.stringify({ name: `op-del-${name}`, status: 'DONE' }) };
    }
    return { status: 200, bodyText: JSON.stringify({ status: 'DONE' }) };
  };

  const scopedJobChannel: GcpScopedJobChannel = {
    mode: 'scoped_workload_agent',
    async checkHealth() {
      const vm = [...vms.values()].at(-1)!;
      return { ok: true, projectId: 'lattice-val-01', zone: 'us-central1-a', receiverId: 'fixture-receiver', instanceId: vm.id,
        instanceName: vm.name, bindingId: vm.labels['aos-binding-id']!, allocationId: vm.labels['lattice-allocation-id']!,
        version: '1.1.0', capabilityScope: 'scoped_validation_receiver' };
    },
    async submitJob(_externalInstanceRef, bundle) {
      const mode = options?.outputMode ?? 'valid';
      const isStudio = bundle.args.some((a) => a.includes('/workspace/in/creative-studio/run-validation.sh'));
      const outPath = isStudio ? 'creative-manifest.json' : 'local-ai-report.json';
      if (mode === 'missing') {
        artifactsByOp.set(bundle.operationId, []);
        return { exitCode: 0, summary: 'GCE job exited 0 without expected output' };
      }
      const content = mode === 'malformed'
        ? Buffer.from('{broken-json', 'utf8')
        : Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              consumer: isStudio ? 'creative-studio' : 'local-ai-cockpit',
              capabilityScope: 'scoped_validation_workload',
              status: 'validated',
              isStandIn: false,
              ambientCredentialsMounted: 0,
              operationId: bundle.operationId,
            }),
            'utf8',
          );
      artifactsByOp.set(bundle.operationId, [
        {
          relativePath: outPath,
          contentBase64: content.toString('base64'),
          sha256: createHash('sha256').update(content).digest('hex'),
          mediaType: 'application/json',
        },
      ]);
      return { exitCode: 0, summary: `GCE scoped validation ran ${bundle.command}` };
    },
    async cancelJob() {
      return { cancelled: true, workloadExited: true, detail: 'Cancelled' };
    },
    async collectArtifacts(_externalInstanceRef, operationId) {
      return artifactsByOp.get(operationId) ?? [];
    },
  };

  return { transport, scopedJobChannel, vms, createdMachineTypes };
}

describe('C3R-2 Mounted Consumer Routes End-to-End (MediaStudio + LaunchProfiles over Docker & GCP)', () => {
  let tmpDir: string;
  let fakeDockerBinary: string;
  const contexts: AppContext[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c3r2-mounted-'));
    fakeDockerBinary = path.join(tmpDir, process.platform === 'win32' ? 'docker.exe' : 'docker');
    fs.writeFileSync(fakeDockerBinary, '');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const ctx of contexts.splice(0)) {
      try { await ctx.nativeHosts?.stop(); } catch { /* ignore */ }
      try { await ctx.localMedia?.shutdown(); } catch { /* ignore */ }
      try { await ctx.localProfiles?.shutdown(); } catch { /* ignore */ }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function buildMountedApp(name: string) {
    const dataDir = path.join(tmpDir, `data-${name}`);
    fs.mkdirSync(dataDir, { recursive: true });
    const cfg = loadConfig({ dataDir, vaultPath: path.join(tmpDir, 'owner-vault') });
    cfg.modules = { ...cfg.modules, 'local-models': true, 'local-media': true };
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      activityBackground: false,
      nativeHostFlags: { compute: true },
    });
    contexts.push(ctx);
    await ctx.nativeHosts?.start();
    const app = createApp(ctx);
    return { ctx, app, manager: ctx.nativeHosts!.computeManager! };
  }

  it('reaches real Docker driver through mounted MediaStudio and LaunchProfiles routes using owner-configured defaultImage without handcrafting spec.image, and refuses arbitrary caller image overrides', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { ctx, app, manager } = await buildMountedApp('docker-ok');
    const dockerSim = createSimulatedDockerRunner({ outputMode: 'valid' });

    const dockerProvider = new DockerComputeProvider({
      driverId: 'docker-local',
      dockerBinary: fakeDockerBinary,
      localDaemonEndpoint: 'npipe:////./pipe/docker_engine',
      defaultImage: OWNER_PINNED_DIGEST,
      allowedImages: [OWNER_PINNED_DIGEST, SECOND_APPROVED_DIGEST],
      runner: dockerSim.runner,
    });
    await manager.registerProvider(dockerProvider);

    const postHeaders = postHeadersFor(ctx);
    const readHeaders = readHeadersFor(ctx);
    const recipe = RECIPES.find((r) => r.kind === 'image') ?? RECIPES[0]!;

    // 1) Arbitrary caller image override NOT in owner-approved pinned digest set is REFUSED (403)
    const evilStudioPreview = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        driverId: 'docker-local',
        image: ALT_UNAPPROVED_DIGEST,
        ttlSeconds: 120,
        budgetCapUsd: 0.5,
      }),
    });
    expect(evilStudioPreview.status).toBe(403);

    const mutableTagPreview = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-12b-q4',
        driverId: 'docker-local',
        spec: { image: 'alpine:latest' },
        ttlSeconds: 120,
        budgetCapUsd: 0.5,
      }),
    });
    expect(mutableTagPreview.status).toBe(400);

    // 2) Mounted Creative Studio preview -> single-use approval -> create using owner defaultImage (NO image in request!)
    const studioPreviewRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        driverId: 'docker-local',
        ttlSeconds: 120,
        budgetCapUsd: 0.5,
      }),
    });
    expect(studioPreviewRes.status).toBe(200);
    const { preview: studioPreview } = (await studioPreviewRes.json()) as {
      preview: { approvalProposalToken: string; spec: Record<string, unknown> };
    };
    expect(studioPreview.approvalProposalToken).toMatch(/^prop_/);
    expect(studioPreview.spec).toEqual({
      consumer: 'creative-studio',
      recipeId: recipe.id,
      image: OWNER_PINNED_DIGEST,
    });

    // Attempting to override image during mounted create with an unapproved digest fails closed (403)
    const evilStudioCreate = await app.request('http://127.0.0.1:4871/api/local-media/studio/create', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        values: { prompt: 'Bypass attempt' },
        compute: {
          driverId: 'docker-local',
          image: ALT_UNAPPROVED_DIGEST,
          ttlSeconds: 120,
          budgetCapUsd: 0.5,
          approvalProposalToken: studioPreview.approvalProposalToken,
          autoStopAfterRun: true,
        },
      }),
    });
    expect(evilStudioCreate.status).toBe(403);

    // Legitimate mounted create WITHOUT handcrafting image succeeds using trusted defaultImage
    const studioCreateRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/create', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        values: { prompt: 'Mounted Docker validation check' },
        compute: {
          targetId: 'compute:docker-local',
          driverId: 'docker-local',
          ttlSeconds: 120,
          budgetCapUsd: 0.5,
          approvalProposalToken: studioPreview.approvalProposalToken,
          autoStopAfterRun: true,
        },
      }),
    });
    expect(studioCreateRes.status).toBe(200);
    const studioItem = (await studioCreateRes.json()) as {
      state: string;
      detail?: string;
      compute?: {
        driverId: string;
        allocationState: string;
        resultKind: string;
        verifiedOutputPath?: string;
        verifiedOutputSha256?: string;
        summary: string;
        computeDescriptor: {
          capabilityScope: string;
          isStandIn: boolean;
          executionMode: string;
          billingBasis: string;
        };
        artifacts: Array<{ relativePath: string; sha256: string; verified: boolean }>;
      };
    };
    expect(studioItem.state).toBe('done');
    expect(studioItem.detail).toContain('Validation workload completed (verified manifest — not GPU image/video generation)');
    expect(studioItem.compute?.driverId).toBe('docker-local');
    expect(studioItem.compute?.allocationState).toBe('cleaned');
    expect(studioItem.compute?.resultKind).toBe('validation_workload');
    expect(studioItem.compute?.computeDescriptor).toMatchObject({
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      executionMode: 'docker_local_container',
      billingBasis: 'local_host_zero_spend',
    });
    expect(studioItem.compute?.verifiedOutputPath).toBe('creative-manifest.json');
    expect(studioItem.compute?.verifiedOutputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(studioItem.compute?.summary).toContain('Validation workload completed (verified manifest — not GPU image/video generation)');

    // 3) Mounted Local AI Cockpit preview -> single-use approval -> run using owner defaultImage
    const cockpitPreviewRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-12b-q4',
        driverId: 'docker-local',
        ttlSeconds: 180,
        budgetCapUsd: 0.5,
      }),
    });
    expect(cockpitPreviewRes.status).toBe(200);
    const { preview: cockpitPreview } = (await cockpitPreviewRes.json()) as {
      preview: { approvalProposalToken: string; spec: Record<string, unknown> };
    };
    expect(cockpitPreview.spec).toEqual({
      consumer: 'local-ai-cockpit',
      modelRef: 'gemma-3-12b-q4',
      image: OWNER_PINNED_DIGEST,
    });

    const cockpitRunRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/run', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-12b-q4',
        taskKind: 'benchmark',
        driverId: 'docker-local',
        ttlSeconds: 180,
        budgetCapUsd: 0.5,
        approvalProposalToken: cockpitPreview.approvalProposalToken,
        autoStopAfterRun: true,
      }),
    });
    expect(cockpitRunRes.status).toBe(200);
    const { run: cockpitRun } = (await cockpitRunRes.json()) as {
      run: {
        driverId: string;
        allocationState: string;
        summary: string;
        resultKind: string;
        verifiedOutputPath?: string;
        verifiedOutputSha256?: string;
        computeDescriptor: {
          capabilityScope: string;
          isStandIn: boolean;
          executionMode: string;
          billingBasis: string;
        };
      };
    };
    expect(cockpitRun.driverId).toBe('docker-local');
    expect(cockpitRun.allocationState).toBe('cleaned');
    expect(cockpitRun.resultKind).toBe('validation_workload');
    expect(cockpitRun.computeDescriptor).toMatchObject({
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      executionMode: 'docker_local_container',
      billingBasis: 'local_host_zero_spend',
    });
    expect(cockpitRun.verifiedOutputPath).toBe('local-ai-report.json');
    expect(cockpitRun.verifiedOutputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(cockpitRun.summary).toContain('Validation workload completed (verified report — not GPU model inference)');

    // Targets endpoint exposes recorded Local AI compute run with descriptor & resultKind
    const targetsRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/targets', {
      headers: readHeaders,
    });
    expect(targetsRes.status).toBe(200);
    const targetsBody = (await targetsRes.json()) as {
      runs: Array<{ resultKind: string; computeDescriptor: { capabilityScope: string } }>;
    };
    expect(targetsBody.runs[0]?.resultKind).toBe('validation_workload');
    expect(targetsBody.runs[0]?.computeDescriptor.capabilityScope).toBe('scoped_validation_workload');

    expect(dockerSim.runImages).toEqual([OWNER_PINNED_DIGEST, OWNER_PINNED_DIGEST]);
    expect(dockerSim.containers.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reaches real GCP driver through mounted MediaStudio and LaunchProfiles routes using owner defaultMachineType and forwards explicit approved machineType while refusing disallowed tiers', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { ctx, app, manager } = await buildMountedApp('gcp-ok');
    const gcpSim = createSimulatedGcpHarness({ outputMode: 'valid' });

    const gcpOptions: GcpComputeProviderOptions = {
      driverId: 'gcp-compute',
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      defaultMachineType: 'e2-micro',
      allowedMachineTypes: ['e2-micro', 'e2-small'],
      acknowledgeNoGcpHardDollarCap: true,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'ephemeral-gcp-test-token' }) },
      transport: gcpSim.transport,
      scopedJobChannel: gcpSim.scopedJobChannel,
    };
    const gcpProvider = new GcpComputeProvider(gcpOptions);
    await manager.registerProvider(gcpProvider);

    const postHeaders = postHeadersFor(ctx);
    const recipe = RECIPES.find((r) => r.kind === 'image') ?? RECIPES[0]!;

    // 1) Disallowed machineType tier refused (403)
    const badTierRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'qwen-3-14b-q4',
        driverId: 'gcp-compute',
        machineType: 'n2-standard-64',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
      }),
    });
    expect(badTierRes.status).toBe(403);

    // 2) Mounted Creative Studio preview + create on GCP using defaultMachineType (NO machineType passed!)
    const studioPreviewRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        driverId: 'gcp-compute',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    });
    expect(studioPreviewRes.status).toBe(200);
    const { preview: studioPreview } = (await studioPreviewRes.json()) as {
      preview: { approvalProposalToken: string; spec: Record<string, unknown>; resolvedTier?: string };
    };
    expect(studioPreview.spec).toEqual({
      consumer: 'creative-studio',
      recipeId: recipe.id,
      machineType: 'e2-micro',
    });
    expect(studioPreview.resolvedTier).toBe('e2-micro');

    const studioCreateRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/create', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        values: { prompt: 'Mounted GCP default machineType check' },
        compute: {
          driverId: 'gcp-compute',
          ttlSeconds: 300,
          budgetCapUsd: 0.5,
          approvalProposalToken: studioPreview.approvalProposalToken,
          autoStopAfterRun: true,
        },
      }),
    });
    expect(studioCreateRes.status).toBe(200);
    const studioCreated = (await studioCreateRes.json()) as {
      state: string;
      detail?: string;
      compute?: {
        allocationState: string;
        resultKind: string;
        verifiedOutputPath?: string;
        verifiedOutputSha256?: string;
        computeDescriptor: { capabilityScope: string; isStandIn: boolean; executionMode: string };
      };
    };
    expect(studioCreated.state).toBe('done');
    expect(studioCreated.compute?.allocationState).toBe('cleaned');
    expect(studioCreated.compute?.resultKind).toBe('validation_workload');
    expect(studioCreated.compute?.computeDescriptor).toMatchObject({
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      executionMode: 'gcp_compute_engine',
    });
    expect(studioCreated.compute?.verifiedOutputPath).toBe('creative-manifest.json');
    expect(studioCreated.compute?.verifiedOutputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(studioCreated.detail).toContain('Validation workload completed (verified manifest — not GPU image/video generation)');

    // 3) Mounted Local AI Cockpit preview + run forwarding explicit approved machineType ('e2-small')
    const cockpitPreviewRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-27b-q4',
        driverId: 'gcp-compute',
        machineType: 'e2-small',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    });
    expect(cockpitPreviewRes.status).toBe(200);
    const { preview: cockpitPreview } = (await cockpitPreviewRes.json()) as {
      preview: { approvalProposalToken: string; spec: Record<string, unknown>; resolvedTier?: string };
    };
    expect(cockpitPreview.spec).toEqual({
      consumer: 'local-ai-cockpit',
      modelRef: 'gemma-3-27b-q4',
      machineType: 'e2-small',
    });
    expect(cockpitPreview.resolvedTier).toBe('e2-small');

    const cockpitRunRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/run', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-27b-q4',
        taskKind: 'eval',
        driverId: 'gcp-compute',
        machineType: 'e2-small',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
        approvalProposalToken: cockpitPreview.approvalProposalToken,
        autoStopAfterRun: true,
      }),
    });
    expect(cockpitRunRes.status).toBe(200);
    const { run: cockpitRun } = (await cockpitRunRes.json()) as {
      run: {
        allocationState: string;
        resultKind: string;
        summary: string;
        verifiedOutputPath?: string;
        verifiedOutputSha256?: string;
        computeDescriptor: { capabilityScope: string; isStandIn: boolean; executionMode: string };
      };
    };
    expect(cockpitRun.allocationState).toBe('cleaned');
    expect(cockpitRun.resultKind).toBe('validation_workload');
    expect(cockpitRun.computeDescriptor).toMatchObject({
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      executionMode: 'gcp_compute_engine',
    });
    expect(cockpitRun.verifiedOutputPath).toBe('local-ai-report.json');
    expect(cockpitRun.verifiedOutputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(cockpitRun.summary).toContain('Validation workload completed (verified report — not GPU model inference)');

    expect(gcpSim.createdMachineTypes).toEqual([
      'zones/us-central1-a/machineTypes/e2-micro',
      'zones/us-central1-a/machineTypes/e2-small',
    ]);
    expect(gcpSim.vms.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses consumer provisioning when a real provider reports executionReady === false (lifecycle-only without execution channel)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { ctx, app, manager } = await buildMountedApp('lifecycle-only');
    const gcpSim = createSimulatedGcpHarness({ outputMode: 'valid' });

    const lifecycleOnlyOptions: GcpComputeProviderOptions = {
      driverId: 'gcp-lifecycle-only',
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      defaultMachineType: 'e2-micro',
      allowedMachineTypes: ['e2-micro'],
      acknowledgeNoGcpHardDollarCap: true,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'ephemeral-gcp-test-token' }) },
      transport: gcpSim.transport,
    };
    const lifecycleOnlyProvider = new GcpComputeProvider(lifecycleOnlyOptions);
    await manager.registerProvider(lifecycleOnlyProvider);

    const readHeaders = readHeadersFor(ctx);
    const postHeaders = postHeadersFor(ctx);
    const recipe = RECIPES[0]!;

    // Targets list marks lifecycle-only driver unavailable with truthful reason
    const targetsRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/targets', {
      headers: readHeaders,
    });
    expect(targetsRes.status).toBe(200);
    const targetsJson = (await targetsRes.json()) as {
      targets: Array<{ driverId?: string; available: boolean; reason?: string }>;
    };
    const gcpTarget = targetsJson.targets.find((t) => t.driverId === 'gcp-lifecycle-only');
    expect(gcpTarget).toBeDefined();
    expect(gcpTarget?.available).toBe(false);
    expect(gcpTarget?.reason).toMatch(/execution channel/i);

    // Mounted preview refuses with 503 UNAVAILABLE for both Creative Studio & Local AI Cockpit
    const studioPreview = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        driverId: 'gcp-lifecycle-only',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    });
    expect(studioPreview.status).toBe(503);

    const cockpitPreview = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-12b-q4',
        driverId: 'gcp-lifecycle-only',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    });
    expect(cockpitPreview.status).toBe(503);
    expect(gcpSim.vms.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails closed with ARTIFACT_VERIFICATION_FAILED when expected output artifact is missing or malformed JSON (and cleans up autoStop allocations)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { ctx, app, manager } = await buildMountedApp('artifact-fail');
    const dockerMissing = createSimulatedDockerRunner({ outputMode: 'missing' });
    const gcpMalformed = createSimulatedGcpHarness({ outputMode: 'malformed' });

    await manager.registerProvider(
      new DockerComputeProvider({
        driverId: 'docker-missing-out',
        dockerBinary: fakeDockerBinary,
        localDaemonEndpoint: 'npipe:////./pipe/docker_engine',
        defaultImage: OWNER_PINNED_DIGEST,
        allowedImages: [OWNER_PINNED_DIGEST],
        runner: dockerMissing.runner,
      }),
    );

    const gcpMalformedOpts: GcpComputeProviderOptions = {
      driverId: 'gcp-malformed-out',
      projectId: 'lattice-val-01',
      zone: 'us-central1-a',
      defaultMachineType: 'e2-micro',
      allowedMachineTypes: ['e2-micro'],
      acknowledgeNoGcpHardDollarCap: true,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'ephemeral-gcp-test-token' }) },
      transport: gcpMalformed.transport,
      scopedJobChannel: gcpMalformed.scopedJobChannel,
    };
    await manager.registerProvider(new GcpComputeProvider(gcpMalformedOpts));

    const postHeaders = postHeadersFor(ctx);
    const recipe = RECIPES.find((r) => r.kind === 'image') ?? RECIPES[0]!;

    // 1) Missing creative-manifest.json on Docker fails closed with ARTIFACT_VERIFICATION_FAILED
    const studioPreviewRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        driverId: 'docker-missing-out',
        ttlSeconds: 120,
        budgetCapUsd: 0.5,
      }),
    });
    expect(studioPreviewRes.status).toBe(200);
    const { preview: studioPreview } = (await studioPreviewRes.json()) as {
      preview: { approvalProposalToken: string };
    };

    const studioFailRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/create', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        values: { prompt: 'Missing manifest check' },
        compute: {
          driverId: 'docker-missing-out',
          ttlSeconds: 120,
          budgetCapUsd: 0.5,
          approvalProposalToken: studioPreview.approvalProposalToken,
          autoStopAfterRun: true,
        },
      }),
    });
    expect(studioFailRes.status).toBe(500);
    const studioFailBody = (await studioFailRes.json()) as { code?: string; error?: string };
    expect(studioFailBody.code).toBe('ARTIFACT_VERIFICATION_FAILED');
    expect(studioFailBody.error).toContain('creative-manifest.json');
    expect(dockerMissing.containers.size).toBe(0);

    // 2) Malformed local-ai-report.json on GCP fails closed with ARTIFACT_VERIFICATION_FAILED
    const cockpitPreviewRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-12b-q4',
        driverId: 'gcp-malformed-out',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    });
    expect(cockpitPreviewRes.status).toBe(200);
    const { preview: cockpitPreview } = (await cockpitPreviewRes.json()) as {
      preview: { approvalProposalToken: string };
    };

    const cockpitFailRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/run', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-12b-q4',
        taskKind: 'eval',
        driverId: 'gcp-malformed-out',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
        approvalProposalToken: cockpitPreview.approvalProposalToken,
        autoStopAfterRun: true,
      }),
    });
    expect(cockpitFailRes.status).toBe(500);
    const cockpitFailBody = (await cockpitFailRes.json()) as { code?: string; error?: string };
    expect(cockpitFailBody.code).toBe('ARTIFACT_VERIFICATION_FAILED');
    expect(cockpitFailBody.error).toMatch(/malformed JSON/i);
    expect(gcpMalformed.vms.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
