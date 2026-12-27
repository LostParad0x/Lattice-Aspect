import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../app.js';
import { LatticeDb } from '../db/lattice-db.js';
import {
  ComputeAllocationManager,
  createGcpLoopbackSshJobChannel,
  createGcpScopedWorkloadReceiver,
  deriveGcpBindingId,
  deriveGcpInstanceName,
  GcpComputeProvider,
  registerComputeRoutes,
  type ComputeStagedBundleFile,
  type GcpHttpRequest,
  type GcpHttpTransport,
  type GcpScopedJobChannel,
  type GcpScopedWorkloadReceiver,
} from './index.js';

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
        timeout: 15_000,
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

interface ChunkedRequestHandle {
  readonly writeChunk: (chunk: string) => Promise<void>;
  readonly finish: (finalChunk?: string) => void;
  readonly response: Promise<{ readonly status: number; readonly bodyText: string }>;
}

function openChunkedLoopbackRequest(params: {
  readonly port: number;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
}): ChunkedRequestHandle {
  let req!: http.ClientRequest;
  const response = new Promise<{ readonly status: number; readonly bodyText: string }>((resolve, reject) => {
    req = http.request(
      {
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: params.port,
        method: 'POST',
        path: params.path,
        headers: {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
          ...boundHeaders(params.port, params.path),
          ...(params.headers ?? {}),
        },
        timeout: 15_000,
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
    req.flushHeaders();
  });

  return {
    writeChunk: (chunk: string) =>
      new Promise<void>((resolve, reject) => {
        req.write(chunk, 'utf8', (err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
    finish: (finalChunk?: string) => {
      if (finalChunk !== undefined) {
        req.end(finalChunk, 'utf8');
      } else {
        req.end();
      }
    },
    response,
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

describe('Batch C Candidate 1 r5 — C4R-1 (GCP Scoped Workload Receiver Process-Boundary Allowlist, Symlink/Path Containment, Identity Custody, Reserve-Before-Spawn & Fence-First Stop)', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let nowMs: number;
  const activeReceivers: GcpScopedWorkloadReceiver[] = [];

  const projectId = 'lattice-val-01';
  const zone = 'us-central1-a';
  const allocId = 'alloc_c4r1_rcv';
  const instanceName = deriveGcpInstanceName(allocId);
  const bindingId = deriveGcpBindingId(projectId, zone, allocId);
  const instanceId = '710000000411';
  const token = 'c4r1-ephemeral-receiver-bearer-secret-991';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c4r1-'));
    workspaceRoot = path.join(tmpDir, 'rcv-ws');
    nowMs = Date.parse('2026-12-09T19:00:00.000Z');
  });

  afterEach(async () => {
    while (activeReceivers.length > 0) {
      const rcv = activeReceivers.pop();
      if (rcv) {
        await rcv.close().catch(() => undefined);
      }
    }
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects runtime-control env, credential env, arbitrary executables, duplicate/oversized staged inputs pre-spawn, strips host NODE_OPTIONS from child, and runs legitimate scoped validation with full identity custody', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const receiver = createGcpScopedWorkloadReceiver({
      port: 0,
      receiverId: 'rcv_c4r1_allowlist',
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId,
      bearerToken: token,
      workspaceRoot,
      maxRequestBodyBytes: 64 * 1024,
      maxStagedTotalBytes: 8 * 1024,
      now: () => new Date(nowMs),
    });
    activeReceivers.push(receiver);
    const addr = await receiver.start();
    recipients.set(addr.port, receiver);

    // 1. Runtime-control and arbitrary caller env keys are ALL rejected 400 INVALID_INPUT pre-spawn (0 workspace dir, 0 children)
    const forbiddenRuntimeEnvs: Array<readonly [string, Record<string, string>]> = [
      ['op_env_node_opts', { NODE_OPTIONS: '--require=/tmp/hijack.js' }],
      ['op_env_node_path', { NODE_PATH: '/tmp/hijack-modules' }],
      ['op_env_node_ca', { NODE_EXTRA_CA_CERTS: '/tmp/evil-ca-bundle' }],
      ['op_env_ld_preload', { LD_PRELOAD: '/tmp/evil.so' }],
      ['op_env_ld_lib', { LD_LIBRARY_PATH: '/tmp/evil-libs' }],
      ['op_env_dyld', { DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib' }],
      ['op_env_path', { PATH: '/tmp/fake-bin' }],
      ['op_env_bash_env', { BASH_ENV: '/tmp/evil.sh' }],
      ['op_env_uv', { UV_THREADPOOL_SIZE: '64' }],
      ['op_env_electron', { ELECTRON_RUN_AS_NODE: '1' }],
      ['op_env_arbitrary', { FOO: 'bar' }],
      ['op_env_bad_delay_hi', { LATTICE_VALIDATION_DELAY_MS: '60001' }],
      ['op_env_bad_delay_neg', { LATTICE_VALIDATION_DELAY_MS: '-10' }],
      ['op_env_bad_delay_nan', { LATTICE_VALIDATION_DELAY_MS: '12ms' }],
      ['op_env_bad_label_ws', { LATTICE_VALIDATION_LABEL: 'bad label with spaces' }],
      ['op_env_bad_label_len', { LATTICE_VALIDATION_LABEL: 'a'.repeat(65) }],
    ];

    for (const [opId, env] of forbiddenRuntimeEnvs) {
      const res = await httpLoopbackRequest({
        port: addr.port,
        method: 'POST',
        path: `/v1/jobs/${opId}/run`,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: opId,
          allocationId: allocId,
          bindingId,
          instanceId,
          command: 'scoped-validation',
          args: [],
          env,
          timeoutSeconds: 10,
          files: [],
        }),
      });
      expect(res.status, `expected 400 for ${opId}`).toBe(400);
      const parsed = JSON.parse(res.bodyText) as { code: string; allocationId: string; bindingId: string; instanceId: string };
      expect(parsed.code).toBe('INVALID_INPUT');
      expect(parsed.allocationId).toBe(allocId);
      expect(parsed.bindingId).toBe(bindingId);
      expect(parsed.instanceId).toBe(instanceId);
      expect(fs.existsSync(path.join(workspaceRoot, 'jobs', opId))).toBe(false);
    }

    // 2. Credential-looking env (and .pem secret paths) STILL return 403 AMBIENT_CREDENTIALS_FORBIDDEN pre-spawn
    for (const [opId, env] of [
      ['op_env_cred', { ANTHROPIC_API_KEY: 'sk-ant-test-never-allowed' }],
      ['op_env_pem_path', { NODE_EXTRA_CA_CERTS: '/tmp/evil-ca.pem' }],
    ] as const) {
      const credRes = await httpLoopbackRequest({
        port: addr.port,
        method: 'POST',
        path: `/v1/jobs/${opId}/run`,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: opId,
          allocationId: allocId,
          bindingId,
          instanceId,
          command: 'scoped-validation',
          args: [],
          env,
          timeoutSeconds: 10,
          files: [],
        }),
      });
      expect(credRes.status, `expected 403 for ${opId}`).toBe(403);
      expect(JSON.parse(credRes.bodyText)).toMatchObject({
        code: 'AMBIENT_CREDENTIALS_FORBIDDEN',
        allocationId: allocId,
        bindingId,
        instanceId,
      });
      expect(fs.existsSync(path.join(workspaceRoot, 'jobs', opId))).toBe(false);
    }

    // 3. Arbitrary caller executables and /bin/sh -c or unapproved script paths are rejected 400 INVALID_INPUT pre-spawn
    const disallowedCommands: Array<readonly [string, string, readonly string[]]> = [
      ['op_cmd_py', 'python3', ['-c', 'print(1)']],
      ['op_cmd_bash', 'bash', ['-c', 'id']],
      ['op_cmd_node', 'node', ['-e', 'process.exit(0)']],
      ['op_cmd_curl', 'curl', ['http://127.0.0.1']],
      ['op_cmd_ps', 'powershell', ['-Command', 'Get-ChildItem']],
      ['op_cmd_sh_c', '/bin/sh', ['-c', 'echo pwn']],
      ['op_cmd_sh_empty', '/bin/sh', []],
      ['op_cmd_sh_other', '/bin/sh', ['/workspace/in/evil.sh']],
    ];
    for (const [opId, command, args] of disallowedCommands) {
      const res = await httpLoopbackRequest({
        port: addr.port,
        method: 'POST',
        path: `/v1/jobs/${opId}/run`,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: opId,
          allocationId: allocId,
          bindingId,
          instanceId,
          command,
          args,
          timeoutSeconds: 10,
          files: [],
        }),
      });
      expect(res.status, `expected 400 for ${opId}`).toBe(400);
      expect(JSON.parse(res.bodyText)).toMatchObject({
        code: 'INVALID_INPUT',
        allocationId: allocId,
        bindingId,
        instanceId,
      });
      expect(fs.existsSync(path.join(workspaceRoot, 'jobs', opId))).toBe(false);
    }

    // 4. Duplicate normalized staged relativePath (400) and total staged bytes cap (413) rejected pre-spawn
    const dupFilesRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_dup_files/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_dup_files',
        allocationId: allocId,
        bindingId,
        instanceId,
        command: 'scoped-validation',
        args: [],
        timeoutSeconds: 10,
        files: [
          makeStagedFile('nested/data.json', '{"v":1}'),
          makeStagedFile('nested\\data.json', '{"v":2}'),
        ],
      }),
    });
    expect(dupFilesRes.status).toBe(400);
    expect(JSON.parse(dupFilesRes.bodyText).code).toBe('INVALID_INPUT');
    expect(fs.existsSync(path.join(workspaceRoot, 'jobs', 'op_dup_files'))).toBe(false);

    const oversizedStageRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_big_stage/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_big_stage',
        allocationId: allocId,
        bindingId,
        instanceId,
        command: 'scoped-validation',
        args: [],
        timeoutSeconds: 10,
        files: [
          makeStagedFile('a.txt', 'a'.repeat(5000)),
          makeStagedFile('b.txt', 'b'.repeat(5000)),
        ],
      }),
    });
    expect(oversizedStageRes.status).toBe(413);
    expect(JSON.parse(oversizedStageRes.bodyText).code).toBe('ARTIFACT_SIZE_EXCEEDED');
    expect(fs.existsSync(path.join(workspaceRoot, 'jobs', 'op_big_stage'))).toBe(false);

    // 5. Legitimate scoped-validation AND /bin/sh approved validation script succeed even when parent process.env.NODE_OPTIONS is poisoned!
    const prevNodeOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = '--c4r1-poison-flag-that-would-crash-node-if-leaked';
    try {
      const genericRes = await httpLoopbackRequest({
        port: addr.port,
        method: 'POST',
        path: '/v1/jobs/op_ok_generic/run',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: 'op_ok_generic',
          allocationId: allocId,
          bindingId,
          instanceId,
          command: 'scoped-validation',
          args: [],
          env: {
            LATTICE_VALIDATION_DELAY_MS: '15',
            LATTICE_VALIDATION_LABEL: 'c4r1-smoke_01:ok',
          },
          timeoutSeconds: 15,
          files: [makeStagedFile('note.txt', 'hello-c4r1')],
        }),
      });
      expect(genericRes.status).toBe(200);
      const genericJson = JSON.parse(genericRes.bodyText) as {
        ok: boolean;
        exitCode: number;
        allocationId: string;
        bindingId: string;
        instanceId: string;
        artifacts: Array<{ relativePath: string; sha256: string; sizeBytes: number }>;
      };
      expect(genericJson).toMatchObject({
        ok: true,
        exitCode: 0,
        allocationId: allocId,
        bindingId,
        instanceId,
      });
      expect(genericJson.artifacts).toHaveLength(1);
      expect(genericJson.artifacts[0]!.relativePath).toBe('validation-report.json');

      const studioInput = JSON.stringify({ recipeId: 'z-image-turbo', promptSummary: 'C4R-1 allowlist' });
      const studioRes = await httpLoopbackRequest({
        port: addr.port,
        method: 'POST',
        path: '/v1/jobs/op_ok_studio/run',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: 'op_ok_studio',
          allocationId: allocId,
          bindingId,
          instanceId,
          command: '/bin/sh',
          args: ['/workspace/in/creative-studio/run-validation.sh', '--recipe', 'z-image-turbo', '--mode', 'scoped-validation'],
          env: { LATTICE_VALIDATION_DELAY_MS: '10' },
          timeoutSeconds: 15,
          files: [makeStagedFile('creative-studio/input-manifest.json', studioInput)],
        }),
      });
      expect(studioRes.status).toBe(200);
      const studioJson = JSON.parse(studioRes.bodyText) as {
        ok: boolean;
        exitCode: number;
        allocationId: string;
        bindingId: string;
        instanceId: string;
        artifacts: Array<{ relativePath: string; sha256: string; sizeBytes: number }>;
      };
      expect(studioJson).toMatchObject({
        ok: true,
        exitCode: 0,
        allocationId: allocId,
        bindingId,
        instanceId,
      });
      expect(studioJson.artifacts[0]!.relativePath).toBe('creative-manifest.json');

      // Verify SHA-256 & identity custody on /artifacts list, /artifacts?path=, and /cancel
      const listArt = await httpLoopbackRequest({
        port: addr.port,
        method: 'GET',
        path: '/v1/jobs/op_ok_generic/artifacts',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(listArt.status).toBe(200);
      const listJson = JSON.parse(listArt.bodyText) as {
        allocationId: string;
        bindingId: string;
        instanceId: string;
        artifacts: Array<{ relativePath: string; sha256: string; sizeBytes: number; contentBase64: string }>;
      };
      expect(listJson).toMatchObject({ allocationId: allocId, bindingId, instanceId });
      const decodedBuf = Buffer.from(listJson.artifacts[0]!.contentBase64, 'base64');
      expect(decodedBuf.byteLength).toBe(listJson.artifacts[0]!.sizeBytes);
      expect(createHash('sha256').update(decodedBuf).digest('hex')).toBe(listJson.artifacts[0]!.sha256);
      expect(JSON.parse(decodedBuf.toString('utf8'))).toMatchObject({
        allocationId: allocId,
        bindingId,
        instanceId,
        validationLabel: 'c4r1-smoke_01:ok',
        ambientCredentialsMounted: 0,
      });

      const singleArt = await httpLoopbackRequest({
        port: addr.port,
        method: 'GET',
        path: '/v1/jobs/op_ok_studio/artifacts?path=creative-manifest.json',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(singleArt.status).toBe(200);
      expect(JSON.parse(singleArt.bodyText)).toMatchObject({
        allocationId: allocId,
        bindingId,
        instanceId,
        artifact: {
          relativePath: 'creative-manifest.json',
          sha256: studioJson.artifacts[0]!.sha256,
        },
      });

      const cancelSettled = await httpLoopbackRequest({
        port: addr.port,
        method: 'POST',
        path: '/v1/jobs/op_ok_studio/cancel',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(cancelSettled.status).toBe(200);
      expect(JSON.parse(cancelSettled.bodyText)).toMatchObject({
        cancelled: true,
        status: 'completed',
        workloadExited: true,
        allocationReusable: true,
        allocationId: allocId,
        bindingId,
        instanceId,
      });
    } finally {
      if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = prevNodeOptions;
    }

    expect(receiver.getActiveChildCount()).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects wrong body.instanceId with 403 IDENTITY_MISMATCH pre-spawn and rejects intermediate symlink segments in out/ on GET /artifacts?path=', async () => {
    const receiver = createGcpScopedWorkloadReceiver({
      port: 0,
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId,
      bearerToken: token,
      workspaceRoot,
      now: () => new Date(nowMs),
    });
    activeReceivers.push(receiver);
    const addr = await receiver.start();
    recipients.set(addr.port, receiver);

    // 1. Wrong body.instanceId -> 403 IDENTITY_MISMATCH (0 fs, 0 spawn)
    const wrongIdRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_wrong_instance/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_wrong_instance',
        allocationId: allocId,
        bindingId,
        instanceId: '999999999999',
        command: 'scoped-validation',
        args: [],
        timeoutSeconds: 10,
        files: [],
      }),
    });
    expect(wrongIdRes.status).toBe(403);
    expect(JSON.parse(wrongIdRes.bodyText)).toMatchObject({
      code: 'IDENTITY_MISMATCH',
      allocationId: allocId,
      bindingId,
      instanceId,
    });
    expect(fs.existsSync(path.join(workspaceRoot, 'jobs', 'op_wrong_instance'))).toBe(false);

    // Non-string body.instanceId -> 400 INVALID_INPUT
    const nonStringIdRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_nonstring_instance/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_nonstring_instance',
        allocationId: allocId,
        bindingId,
        instanceId: 710000000411,
        command: 'scoped-validation',
        args: [],
        timeoutSeconds: 10,
        files: [],
      }),
    });
    expect(nonStringIdRes.status).toBe(400);
    expect(JSON.parse(nonStringIdRes.bodyText).code).toBe('INVALID_INPUT');
    expect(fs.existsSync(path.join(workspaceRoot, 'jobs', 'op_nonstring_instance'))).toBe(false);

    // 2. Run a valid job, then plant an intermediate symlink/junction inside out/ pointing outside sandbox
    const okRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_symlink_out/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_symlink_out',
        allocationId: allocId,
        bindingId,
        instanceId,
        command: 'scoped-validation',
        args: [],
        timeoutSeconds: 10,
        files: [],
      }),
    });
    expect(okRes.status).toBe(200);

    const outsideDir = path.join(tmpDir, 'outside-secret-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'leaked.txt'), 'TOP-SECRET-OUTSIDE-CONTENT', 'utf8');

    const nestedDir = path.join(workspaceRoot, 'jobs', 'op_symlink_out', 'out', 'nested');
    fs.mkdirSync(nestedDir, { recursive: true });
    const symlinkSeg = path.join(nestedDir, 'link-seg');
    fs.symlinkSync(outsideDir, symlinkSeg, process.platform === 'win32' ? 'junction' : 'dir');

    const symlinkArtRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'GET',
      path: '/v1/jobs/op_symlink_out/artifacts?path=nested/link-seg/leaked.txt',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(symlinkArtRes.status).toBe(400);
    expect(symlinkArtRes.bodyText).not.toContain('TOP-SECRET-OUTSIDE-CONTENT');
    expect(JSON.parse(symlinkArtRes.bodyText)).toMatchObject({
      code: 'UNSAFE_PATH',
      allocationId: allocId,
      bindingId,
      instanceId,
    });

    // Listing artifacts also refuses the symlink segment inside out/
    const symlinkListRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'GET',
      path: '/v1/jobs/op_symlink_out/artifacts',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(symlinkListRes.status).toBe(400);
    expect(JSON.parse(symlinkListRes.bodyText).code).toBe('UNSAFE_PATH');
  });

  it('enforces reserve-before-spawn on duplicate delayed-body requests so strictly one child executes and workspace is never clobbered', async () => {
    const receiver = createGcpScopedWorkloadReceiver({
      port: 0,
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId,
      bearerToken: token,
      workspaceRoot,
      now: () => new Date(nowMs),
    });
    activeReceivers.push(receiver);
    const addr = await receiver.start();
    recipients.set(addr.port, receiver);

    const bodyA = JSON.stringify({
      operationId: 'op_race_1',
      allocationId: allocId,
      bindingId,
      instanceId,
      command: 'scoped-validation',
      args: [],
      env: {
        LATTICE_VALIDATION_DELAY_MS: '250',
        LATTICE_VALIDATION_LABEL: 'race-req-A',
      },
      timeoutSeconds: 15,
      files: [makeStagedFile('payload.txt', 'from-request-A')],
    });
    const bodyB = JSON.stringify({
      operationId: 'op_race_1',
      allocationId: allocId,
      bindingId,
      instanceId,
      command: 'scoped-validation',
      args: [],
      env: {
        LATTICE_VALIDATION_DELAY_MS: '250',
        LATTICE_VALIDATION_LABEL: 'race-req-B',
      },
      timeoutSeconds: 15,
      files: [makeStagedFile('payload.txt', 'from-request-B')],
    });

    // Open BOTH chunked requests simultaneously and send only partial bodies so both pass pre-body checks
    const reqA = openChunkedLoopbackRequest({
      port: addr.port,
      path: '/v1/jobs/op_race_1/run',
      headers: { authorization: `Bearer ${token}` },
    });
    const reqB = openChunkedLoopbackRequest({
      port: addr.port,
      path: '/v1/jobs/op_race_1/run',
      headers: { authorization: `Bearer ${token}` },
    });

    const splitA = Math.floor(bodyA.length / 2);
    const splitB = Math.floor(bodyB.length / 2);
    await Promise.all([
      reqA.writeChunk(bodyA.slice(0, splitA)),
      reqB.writeChunk(bodyB.slice(0, splitB)),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 80));

    // Neither request has spawned yet while bodies are incomplete
    expect(receiver.getActiveChildCount()).toBe(0);

    // Track peak active child count while releasing both bodies concurrently
    let peakActiveChildren = 0;
    const sampler = setInterval(() => {
      peakActiveChildren = Math.max(peakActiveChildren, receiver.getActiveChildCount());
    }, 10);

    let resA: { readonly status: number; readonly bodyText: string };
    let resB: { readonly status: number; readonly bodyText: string };
    try {
      reqA.finish(bodyA.slice(splitA));
      reqB.finish(bodyB.slice(splitB));
      [resA, resB] = await Promise.all([reqA.response, reqB.response]);
    } finally {
      clearInterval(sampler);
    }

    expect(peakActiveChildren).toBeLessThanOrEqual(1);
    expect(receiver.getActiveChildCount()).toBe(0);

    const results = [
      { label: 'race-req-A', payload: 'from-request-A', res: resA },
      { label: 'race-req-B', payload: 'from-request-B', res: resB },
    ];
    const winners = results.filter((r) => r.res.status === 200);
    const losers = results.filter((r) => r.res.status === 409);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);

    const winner = winners[0]!;
    const loser = losers[0]!;
    const loserJson = JSON.parse(loser.res.bodyText) as {
      code: string;
      priorStatus: string;
      allocationId: string;
      bindingId: string;
      instanceId: string;
    };
    expect(['JOB_ALREADY_RUNNING', 'JOB_ALREADY_SETTLED']).toContain(loserJson.code);
    expect(['reserving', 'running', 'completed']).toContain(loserJson.priorStatus);
    expect(loserJson).toMatchObject({ allocationId: allocId, bindingId, instanceId });

    // Workspace and output artifact match strictly the single winner (never clobbered by the duplicate)
    const artRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'GET',
      path: '/v1/jobs/op_race_1/artifacts?path=validation-report.json',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(artRes.status).toBe(200);
    const artJson = JSON.parse(artRes.bodyText) as { artifact: { contentBase64: string } };
    const report = JSON.parse(Buffer.from(artJson.artifact.contentBase64, 'base64').toString('utf8')) as {
      validationLabel: string;
      stagedFiles: Array<{ relativePath: string; sha256: string }>;
    };
    expect(report.validationLabel).toBe(winner.label);
    expect(report.stagedFiles[0]!.sha256).toBe(createHash('sha256').update(winner.payload, 'utf8').digest('hex'));

    // A later duplicate after settlement also fails closed with 409 JOB_ALREADY_SETTLED
    const replayRes = await httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_race_1/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: bodyB,
    });
    expect(replayRes.status).toBe(409);
    expect(JSON.parse(replayRes.bodyText)).toMatchObject({
      code: 'JOB_ALREADY_SETTLED',
      priorStatus: 'completed',
      allocationId: allocId,
      bindingId,
      instanceId,
    });
  });

  it('re-checks live bearer token expiry after body await and refuses pre-spawn with 401 TOKEN_EXPIRED (zero fs, zero children)', async () => {
    const tokenExpiresAtMs = nowMs + 5_000;
    const receiver = createGcpScopedWorkloadReceiver({
      port: 0,
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId,
      bearerToken: token,
      tokenExpiresAtMs,
      workspaceRoot,
      now: () => new Date(nowMs),
    });
    activeReceivers.push(receiver);
    const addr = await receiver.start();
    recipients.set(addr.port, receiver);

    const fullBody = JSON.stringify({
      operationId: 'op_exp_body',
      allocationId: allocId,
      bindingId,
      instanceId,
      command: 'scoped-validation',
      args: [],
      timeoutSeconds: 10,
      files: [makeStagedFile('input.txt', 'must-never-stage')],
    });
    const split = Math.floor(fullBody.length / 2);

    // Start chunked /run while token is still valid
    const chunked = openChunkedLoopbackRequest({
      port: addr.port,
      path: '/v1/jobs/op_exp_body/run',
      headers: { authorization: `Bearer ${token}` },
    });
    await chunked.writeChunk(fullBody.slice(0, split));
    await new Promise((resolve) => setTimeout(resolve, 80));

    // Advance injectable clock past tokenExpiresAtMs BEFORE finishing body
    nowMs = tokenExpiresAtMs + 1_000;
    chunked.finish(fullBody.slice(split));

    const res = await chunked.response;
    expect(res.status).toBe(401);
    expect(JSON.parse(res.bodyText)).toMatchObject({
      code: 'TOKEN_EXPIRED',
      allocationId: allocId,
      bindingId,
      instanceId,
    });
    expect(fs.existsSync(path.join(workspaceRoot, 'jobs', 'op_exp_body'))).toBe(false);
    expect(receiver.getActiveChildCount()).toBe(0);
  });

  it('fences new /run admissions synchronously on stop(), refuses in-flight chunked /run with 503 RECEIVER_CLOSING, and drains active children cleanly', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const receiver = createGcpScopedWorkloadReceiver({
      port: 0,
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId,
      bearerToken: token,
      workspaceRoot,
      now: () => new Date(nowMs),
    });
    activeReceivers.push(receiver);
    const addr = await receiver.start();
    recipients.set(addr.port, receiver);

    // 1. Start a long-running delayed job and wait until its child process is active
    const activeRunPromise = httpLoopbackRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/jobs/op_active_drain/run',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op_active_drain',
        allocationId: allocId,
        bindingId,
        instanceId,
        command: 'scoped-validation',
        args: [],
        env: { LATTICE_VALIDATION_DELAY_MS: '15000' },
        timeoutSeconds: 30,
        files: [],
      }),
    });
    await waitForCondition(() => receiver.getActiveChildCount() === 1);

    // 2. Simultaneously start a chunked /run request and hold its body open across stop()
    const pendingBody = JSON.stringify({
      operationId: 'op_close_race',
      allocationId: allocId,
      bindingId,
      instanceId,
      command: 'scoped-validation',
      args: [],
      timeoutSeconds: 10,
      files: [makeStagedFile('late.txt', 'must-not-stage-while-closing')],
    });
    const split = Math.floor(pendingBody.length / 2);
    const chunkedRun = openChunkedLoopbackRequest({
      port: addr.port,
      path: '/v1/jobs/op_close_race/run',
      headers: { authorization: `Bearer ${token}` },
    });
    await chunkedRun.writeChunk(pendingBody.slice(0, split));
    await new Promise((resolve) => setTimeout(resolve, 80));

    // 3. Call stop() -> closing fence engages SYNCHRONOUSLY before awaiting drain
    const stopPromise = receiver.stop();
    expect(receiver.isClosing()).toBe(true);

    // 4. Finish sending the chunked /run body after stop() has fenced admission
    chunkedRun.finish(pendingBody.slice(split));

    const [chunkedRes, activeRes] = await Promise.all([chunkedRun.response, activeRunPromise]);
    await stopPromise;

    // Chunked /run was refused 503 RECEIVER_CLOSING with zero fs and zero second child
    expect(chunkedRes.status).toBe(503);
    expect(JSON.parse(chunkedRes.bodyText)).toMatchObject({
      code: 'RECEIVER_CLOSING',
      allocationId: allocId,
      bindingId,
      instanceId,
    });
    expect(fs.existsSync(path.join(workspaceRoot, 'jobs', 'op_close_race'))).toBe(false);

    // Active child was terminated and drained cleanly with truthful cancelled response
    expect(activeRes.status).toBe(409);
    expect(JSON.parse(activeRes.bodyText)).toMatchObject({
      ok: false,
      status: 'cancelled',
      allocationId: allocId,
      bindingId,
      instanceId,
    });
    expect(receiver.getActiveChildCount()).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

interface MockMountedGceVm {
  readonly id: string;
  readonly name: string;
  readonly zone: string;
  readonly selfLink: string;
  status: string;
  readonly machineType: string;
  readonly labels: Record<string, string>;
  readonly metadata: { items: Array<{ key: string; value: string }> };
  readonly creationTimestamp: string;
}

function createMountedMockGceTransport(params: {
  readonly projectId: string;
  readonly zone: string;
  readonly now: () => Date;
}) {
  const requests: GcpHttpRequest[] = [];
  const vms = new Map<string, MockMountedGceVm>();
  let nextNumericId = 710000000801;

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

  return { requests, vms, transport };
}

describe('Batch C Candidate 1 r5 — Integrated Mounted Route E2E (registerComputeRoutes -> ComputeAllocationManager -> GcpComputeProvider -> real loopback GcpScopedWorkloadReceiver)', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let nowMs: number;
  let db: LatticeDb;
  let manager: ComputeAllocationManager;
  const activeReceivers: GcpScopedWorkloadReceiver[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c4r1-mounted-'));
    workspaceRoot = path.join(tmpDir, 'rcv-ws');
    nowMs = Date.parse('2026-12-09T19:30:00.000Z');
    db = LatticeDb.open(tmpDir, { now: () => new Date(nowMs) });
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

  it('rejects NODE_OPTIONS and LD_PRELOAD pre-spawn on POST /compute/allocations/:id/jobs (400 INVALID_INPUT, ready, 0 receiver /run, 0 children) and executes a legitimate scoped validation job end-to-end with verified SHA-256 artifacts and clean teardown', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const projectId = 'lattice-val-01';
    const zone = 'us-central1-a';
    const approvalToken = 'apr_mounted_e2e_valid_token';
    const channelSecret = 'c4r1-mounted-loopback-bearer-secret-411';

    manager = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (id) => id === approvalToken,
      vaultPath: path.join(tmpDir, 'owner-vault'),
      dataDir: path.join(tmpDir, 'app-data'),
      budgetMeterIntervalMs: 0,
      jobCancelTimeoutMs: 2_000,
      providerLookupTimeoutMs: 1_000,
    });

    const gce = createMountedMockGceTransport({
      projectId,
      zone,
      now: () => new Date(nowMs),
    });

    const liveChannelRef: { current?: GcpScopedJobChannel } = {};
    const delegatedChannel: GcpScopedJobChannel = {
      mode: 'loopback_ssh_tunnel',
      enabled: true,
      checkHealth: () => {
        if (!liveChannelRef.current?.checkHealth) {
          throw new Error('Loopback receiver channel not initialized');
        }
        return liveChannelRef.current.checkHealth();
      },
      submitJob: (ref, bundle, opts) => {
        if (!liveChannelRef.current) {
          throw new Error('Loopback receiver channel not initialized');
        }
        return liveChannelRef.current.submitJob(ref, bundle, opts);
      },
      cancelJob: (ref, operationId, reason, recipient) => {
        if (!liveChannelRef.current?.cancelJob) {
          throw new Error('Loopback receiver channel not initialized');
        }
        return liveChannelRef.current.cancelJob(ref, operationId, reason, recipient);
      },
      collectArtifacts: (ref, operationId, recipient) => {
        if (!liveChannelRef.current) {
          throw new Error('Loopback receiver channel not initialized');
        }
        return liveChannelRef.current.collectArtifacts(ref, operationId, recipient);
      },
    };

    const gcpProvider = new GcpComputeProvider({
      driverId: 'gcp-compute',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: 'tok-gce-mounted-e2e' }) },
      transport: gce.transport,
      scopedJobChannel: delegatedChannel,
      acknowledgeNoGcpHardDollarCap: true,
      maxValidationBudgetUsd: 1.0,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    await manager.registerProvider(gcpProvider);

    const api = new Hono();
    api.use('*', async (c, next) => {
      c.set('listener', { door: false, origins: ['http://127.0.0.1:4871'] });
      await next();
    });
    const minimalCtx = {
      orchestration: { approvalToken },
      nativeHosts: {
        flags: { compute: true },
        computeManager: manager,
      },
    } as unknown as AppContext;
    registerComputeRoutes(api, minimalCtx);

    const postHeaders = {
      origin: 'http://127.0.0.1:4871',
      'x-agentic-os-approval': approvalToken,
      'content-type': 'application/json',
    };

    // 1. Preview + provision via mounted routes
    const previewRes = await api.request('http://127.0.0.1:4871/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        driverId: 'gcp-compute',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
        spec: { machineType: 'e2-micro' },
      }),
    });
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      available: boolean;
      executionReady: boolean;
      approvalProposalToken: string;
    };
    expect(previewJson.available).toBe(true);
    expect(previewJson.executionReady).toBe(true);
    expect(previewJson.approvalProposalToken).toBeTruthy();

    const provisionRes = await api.request('http://127.0.0.1:4871/compute/allocations', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        driverId: 'gcp-compute',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
        spec: { machineType: 'e2-micro' },
        approvalProposalToken: previewJson.approvalProposalToken,
      }),
    });
    expect(provisionRes.status).toBe(201);
    const provisionJson = (await provisionRes.json()) as {
      allocation: { id: string; state: string };
    };
    const allocId = provisionJson.allocation.id;
    expect(provisionJson.allocation.state).toBe('ready');

    const instanceName = deriveGcpInstanceName(allocId);
    const bindingId = deriveGcpBindingId(projectId, zone, allocId);
    const createdVm = gce.vms.get(instanceName);
    expect(createdVm).toBeDefined();
    const instanceId = createdVm!.id;

    // 2. Start real loopback GcpScopedWorkloadReceiver on 127.0.0.1:0 bound to exact VM identity
    const receiver = createGcpScopedWorkloadReceiver({
      port: 0,
      receiverId: 'rcv_mounted_e2e',
      bindingId,
      allocationId: allocId,
      projectId,
      zone,
      instanceName,
      instanceId,
      bearerToken: channelSecret,
      workspaceRoot,
      now: () => new Date(nowMs),
    });
    activeReceivers.push(receiver);
    const rcvAddr = await receiver.start();
    expect(rcvAddr.host).toBe('127.0.0.1');
    expect(rcvAddr.port).toBeGreaterThan(0);

    const observedReceiverCalls: Array<{ readonly method: string; readonly path: string }> = [];
    const spiedHttpRequest: typeof http.request = ((
      options: string | URL | http.RequestOptions,
      cb?: (res: http.IncomingMessage) => void,
    ) => {
      if (typeof options === 'object' && !(options instanceof URL)) {
        observedReceiverCalls.push({
          method: String(options.method ?? 'GET'),
          path: String(options.path ?? ''),
        });
      }
      return http.request(options as http.RequestOptions, cb);
    }) as typeof http.request;

    liveChannelRef.current = createGcpLoopbackSshJobChannel({
      enabled: true,
      projectId,
      zone,
      loopbackPort: rcvAddr.port,
      channelToken: channelSecret,
      httpRequest: spiedHttpRequest,
    });

    // 3. Reject NODE_OPTIONS and LD_PRELOAD pre-spawn on POST /compute/allocations/:id/jobs
    for (const [opId, env] of [
      ['op_mounted_node_opts', { NODE_OPTIONS: '--require=/tmp/hijack.js' }],
      ['op_mounted_ld_preload', { LD_PRELOAD: '/tmp/evil.so' }],
    ] as const) {
      const rejectRes = await api.request(`http://127.0.0.1:4871/compute/allocations/${encodeURIComponent(allocId)}/jobs`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({
          operationId: opId,
          command: 'scoped-validation',
          args: [],
          files: [],
          timeoutSeconds: 20,
          env,
        }),
      });
      expect(rejectRes.status, `expected 400 for ${opId}`).toBe(400);
      const rejectJson = (await rejectRes.json()) as { code: string; error: string };
      expect(rejectJson.code).toBe('INVALID_INPUT');
      expect(manager.getAllocation(allocId)?.state).toBe('ready');
      expect(fs.existsSync(path.join(workspaceRoot, 'jobs', opId))).toBe(false);
    }
    expect(observedReceiverCalls.filter((call) => call.path.endsWith('/run'))).toHaveLength(0);
    expect(observedReceiverCalls).toHaveLength(0);
    expect(receiver.getActiveChildCount()).toBe(0);

    // 4. Execute a legitimate scoped validation job end-to-end through the mounted route
    const okRes = await api.request(`http://127.0.0.1:4871/compute/allocations/${encodeURIComponent(allocId)}/jobs`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        operationId: 'op_mounted_e2e_ok',
        command: 'scoped-validation',
        args: [],
        files: [],
        timeoutSeconds: 20,
        env: { LATTICE_VALIDATION_LABEL: 'mounted-e2e-ok' },
      }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      job: { allocationId: string; operationId: string; exitCode: number };
    };
    expect(okJson.job).toMatchObject({
      allocationId: allocId,
      operationId: 'op_mounted_e2e_ok',
      exitCode: 0,
    });
    expect(observedReceiverCalls.filter((call) => call.path === '/v1/health')).toHaveLength(1);
    expect(observedReceiverCalls.filter((call) => call.path === '/v1/jobs/op_mounted_e2e_ok/run')).toHaveLength(1);
    expect(receiver.getActiveChildCount()).toBe(0);

    // 5. Pull and verify SHA-256 artifacts through mounted route
    const pullRes = await api.request(
      `http://127.0.0.1:4871/compute/allocations/${encodeURIComponent(allocId)}/artifacts/op_mounted_e2e_ok/pull`,
      {
        method: 'POST',
        headers: postHeaders,
        body: '{}',
      },
    );
    expect(pullRes.status).toBe(200);
    const pullJson = (await pullRes.json()) as {
      artifacts: Array<{
        relativePath: string;
        sha256: string;
        sizeBytes: number;
        verified: boolean;
      }>;
    };
    expect(pullJson.artifacts).toHaveLength(1);
    const pulledArtifact = pullJson.artifacts[0]!;
    expect(pulledArtifact.relativePath).toBe('validation-report.json');
    expect(pulledArtifact.verified).toBe(true);

    const diskReportPath = path.join(workspaceRoot, 'jobs', 'op_mounted_e2e_ok', 'out', 'validation-report.json');
    const diskBytes = fs.readFileSync(diskReportPath);
    expect(pulledArtifact.sha256).toBe(createHash('sha256').update(diskBytes).digest('hex'));
    expect(pulledArtifact.sizeBytes).toBe(diskBytes.byteLength);
    expect(JSON.parse(diskBytes.toString('utf8'))).toMatchObject({
      capabilityScope: 'scoped_validation_workload',
      status: 'validated',
      isStandIn: false,
      ambientCredentialsMounted: 0,
      operationId: 'op_mounted_e2e_ok',
      allocationId: allocId,
      bindingId,
      instanceId,
      validationLabel: 'mounted-e2e-ok',
    });

    // 6. Clean up cleanly through mounted stop route
    const stopRes = await api.request(`http://127.0.0.1:4871/compute/allocations/${encodeURIComponent(allocId)}/stop`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ reason: 'Mounted E2E verification complete' }),
    });
    expect(stopRes.status).toBe(200);
    const stopJson = (await stopRes.json()) as { allocation: { id: string; state: string } };
    expect(stopJson.allocation).toMatchObject({ id: allocId, state: 'cleaned' });
    expect(manager.getAllocation(allocId)?.state).toBe('cleaned');
    expect(gce.vms.size).toBe(0);
    expect(receiver.getActiveChildCount()).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
