import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProcessHost } from '../../../process/host.js';
import { RuntimeHostClient } from '../../../runtime-host/client.js';
import {
  RuntimeHostServer,
  spawnRuntimeHostProcess,
  type SpawnedRuntimeHostHandle,
} from '../../../runtime-host/host-process.js';
import { ManagedRuntimeHostAdapter } from '../../../runtime-host/managed-adapter.js';
import { SupervisedRuntimeHostClient } from '../../../runtime-host/supervised-client.js';
import {
  buildPolicyEnvelope,
  digestPolicyEnvelope,
  verifyPolicyEnvelopeComplete,
  type RuntimeHostPolicyEnvelopeInput,
} from '../host-policy-transport.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..', '..');

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function makeBasePolicyInput(workDir: string, overrides: Partial<RuntimeHostPolicyEnvelopeInput> = {}): RuntimeHostPolicyEnvelopeInput {
  return {
    provider: 'claude',
    confinement: 'project-restricted',
    cwd: workDir,
    allowedRoots: [workDir],
    protectedRoots: [path.join(workDir, '.protected')],
    attachmentRoots: [path.join(workDir, 'attachments')],
    hostTools: ['vault_read'],
    vaultReadRoots: [path.join(workDir, 'vault-read')],
    vaultWriteRoots: [],
    searchProtected: true,
    visibility: 'durable',
    watcherOutsideSource: false,
    accountIdentity: 'acct-primary',
    title: 'Policy Transport Session',
    networkGrant: { mode: 'off' },
    perTurn: {
      hasContextPack: true,
      imageCount: 0,
      defaultEffort: 'medium',
      stagedSkillNames: ['code-review'],
    },
    ...overrides,
  };
}

describe('Track A2 — Authenticated policy transport (C1), PID-identity lock safety & quarantine recovery', () => {
  const tempDirs: string[] = [];
  const servers: RuntimeHostServer[] = [];
  const spawnedHosts: SpawnedRuntimeHostHandle[] = [];
  const supervisedClients: SupervisedRuntimeHostClient[] = [];
  const clients: RuntimeHostClient[] = [];
  const rawChildren: ChildProcess[] = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (supervisedClients.length > 0) {
      await supervisedClients.pop()?.shutdown().catch(() => undefined);
    }
    while (clients.length > 0) {
      clients.pop()?.disconnect();
    }
    while (servers.length > 0) {
      await servers.pop()?.close().catch(() => undefined);
    }
    while (spawnedHosts.length > 0) {
      spawnedHosts.pop()?.kill();
    }
    while (rawChildren.length > 0) {
      const child = rawChildren.pop();
      try { child?.kill('SIGKILL'); } catch { /* already dead */ }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('builds and verifies complete policy envelopes and fails closed on tampering, bare networkGranted, secret keys, and retired cursor', () => {
    const workDir = mkTemp('lattice-a2-policy-unit-');
    const offEnvelope = buildPolicyEnvelope(makeBasePolicyInput(workDir));
    expect(offEnvelope.schemaVersion).toBe(1);
    expect(offEnvelope.envelopeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyPolicyEnvelopeComplete(offEnvelope)).toEqual({ ok: true, envelope: offEnvelope });

    // Deterministic canonical digest regardless of property insertion order.
    const { envelopeDigest, ...body } = offEnvelope;
    const reorderedBody = Object.fromEntries(Object.entries(body).reverse()) as typeof body;
    expect(digestPolicyEnvelope(reorderedBody)).toBe(envelopeDigest);

    // Structured network allowlist is accepted.
    const allowlistEnvelope = buildPolicyEnvelope(
      makeBasePolicyInput(workDir, {
        networkGrant: { mode: 'allowlist', destinations: ['api.anthropic.com', 'docs.example.com'] },
      }),
    );
    expect(verifyPolicyEnvelopeComplete(allowlistEnvelope).ok).toBe(true);

    // Tampered digest or tampered field is rejected fail-closed.
    const badDigest = verifyPolicyEnvelopeComplete({ ...offEnvelope, envelopeDigest: '0'.repeat(64) });
    expect(badDigest).toMatchObject({ ok: false, code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    const tamperedCwd = verifyPolicyEnvelopeComplete({ ...offEnvelope, cwd: path.join(workDir, 'other') });
    expect(tamperedCwd).toMatchObject({ ok: false, code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // Bare legacy networkGranted: true without structured destinations is refused fail-closed.
    expect(() =>
      buildPolicyEnvelope({
        ...makeBasePolicyInput(workDir),
        networkGranted: true,
      }),
    ).toThrowError(/networkGranted/i);

    expect(() =>
      buildPolicyEnvelope({
        ...makeBasePolicyInput(workDir),
        networkGrant: undefined as unknown as RuntimeHostPolicyEnvelopeInput['networkGrant'],
        networkGranted: true,
      }),
    ).toThrowError(/networkGranted/i);

    // Empty allowlist destinations is refused fail-closed.
    expect(() =>
      buildPolicyEnvelope(
        makeBasePolicyInput(workDir, {
          networkGrant: { mode: 'allowlist', destinations: [] },
        }),
      ),
    ).toThrow();

    // All 10 forbidden secret-bearing key names are rejected recursively by both build and verify.
    const forbiddenKeys = [
      'apiKey',
      'accessToken',
      'refreshToken',
      'cookie',
      'pageKey',
      'authorization',
      'password',
      'secret',
      'token',
      'credential',
    ] as const;

    for (const secretKey of forbiddenKeys) {
      expect(() =>
        buildPolicyEnvelope({
          ...makeBasePolicyInput(workDir),
          [secretKey]: 'redacted-test-value',
        } as unknown as RuntimeHostPolicyEnvelopeInput),
      ).toThrowError(/secret-bearing key/i);

      expect(() =>
        buildPolicyEnvelope({
          ...makeBasePolicyInput(workDir),
          perTurn: {
            hasContextPack: true,
            imageCount: 0,
            [secretKey]: 'nested-secret',
          },
        } as unknown as RuntimeHostPolicyEnvelopeInput),
      ).toThrowError(/secret-bearing key/i);

      const verifyRes = verifyPolicyEnvelopeComplete({
        ...offEnvelope,
        [secretKey]: 'injected',
      });
      expect(verifyRes).toMatchObject({
        ok: false,
        code: 'RUNTIME_HOST_POLICY_INCOMPLETE',
        noRuntimeEffects: true,
      });
    }

    // Retired provider 'cursor' is refused fail-closed in both build and verify.
    for (const retired of ['cursor', 'cursor_removed']) {
      let caught: (Error & { code?: string; noRuntimeEffects?: boolean }) | undefined;
      try {
        buildPolicyEnvelope(makeBasePolicyInput(workDir, { provider: retired as unknown as 'claude' }));
      } catch (err) {
        caught = err as Error & { code?: string; noRuntimeEffects?: boolean };
      }
      expect(caught?.code).toBe('RETIRED_BACKEND');
      expect(caught?.noRuntimeEffects).toBe(true);

      expect(verifyPolicyEnvelopeComplete({ ...offEnvelope, provider: retired })).toMatchObject({
        ok: false,
        code: 'RUNTIME_HOST_POLICY_INCOMPLETE',
        noRuntimeEffects: true,
      });
    }
  });

  it('enforces fail-closed policyEnvelope on real out-of-process host-process.ts child (refuses missing/tampered/mismatched; admits valid envelope on stand-in driver)', async () => {
    const root = mkTemp('lattice-a2-oop-policy-');
    const workDir = path.join(root, 'workspace');
    const otherDir = path.join(root, 'other-dir');
    const protectedDir = path.join(workDir, '.protected');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    fs.mkdirSync(protectedDir, { recursive: true });

    // Part A: Real `spawnRuntimeHostProcess()` (`runRuntimeHostMain()` boots with `defaultDriversFailClosed: true`).
    const mainHost = await spawnRuntimeHostProcess({
      journalDir: path.join(root, 'main-journal'),
      dataDir: path.join(root, 'main-data'),
      backend: 'auto',
    });
    spawnedHosts.push(mainHost);

    const mainClient = new RuntimeHostClient({ endpoint: mainHost.endpoint, authToken: mainHost.authToken });
    clients.push(mainClient);
    await mainClient.connect();

    // Missing policyEnvelope fails closed with RUNTIME_HOST_POLICY_INCOMPLETE + noRuntimeEffects: true.
    await expect(
      mainClient.openSession({
        sessionId: 'sess-main-missing',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    await expect(
      mainClient.dispatchSessionTurn({
        operationId: 'op-main-missing',
        orderingScope: 'scope-main',
        sessionId: 'sess-main-missing',
        fencingEpoch: 1,
        text: 'never run',
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // Tampered policyEnvelope fails closed.
    const validMainEnvelope = buildPolicyEnvelope(makeBasePolicyInput(workDir));
    await expect(
      mainClient.openSession({
        sessionId: 'sess-main-tampered',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
        policyEnvelope: { ...validMainEnvelope, envelopeDigest: 'f'.repeat(64) },
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // Secret-bearing key in policyEnvelope fails closed.
    await expect(
      mainClient.openSession({
        sessionId: 'sess-main-secret',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
        policyEnvelope: { ...validMainEnvelope, apiKey: 'sk-should-reject' } as unknown as typeof validMainEnvelope,
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    await mainClient.shutdownHost();

    // Part B: Real out-of-process `RuntimeHostServer({ defaultDriversFailClosed: true })` child with stand-in driver.
    const standInJournalDir = path.join(root, 'standin-journal');
    const standInScript = path.join(root, 'standin-host-child.mts');
    const hostProcessUrl = pathToFileURL(path.join(REPO_ROOT, 'server', 'runtime-host', 'host-process.ts')).href;
    const standInEndpoint = process.platform === 'win32'
      ? `\\\\.\\pipe\\lattice-a2-c1-${process.pid}-${Date.now()}`
      : path.join(root, 'standin-c1.sock');
    const standInToken = 'c'.repeat(64);
    const traceFile = path.join(root, 'driver-trace.json');

    fs.writeFileSync(
      standInScript,
      `
import fs from 'node:fs';
import { RuntimeHostServer } from ${JSON.stringify(hostProcessUrl)};

const trace = { openCalls: 0, lastSpec: null as Record<string, unknown> | null, turnCalls: 0, deniedToolOk: false, allowedToolText: '' };
const writeTrace = () => fs.writeFileSync(${JSON.stringify(traceFile)}, JSON.stringify(trace), 'utf8');
writeTrace();

const capabilities = {
  streaming: true,
  cooperativeStop: true,
  interactiveApprovals: false,
  interactiveQuestions: false,
  hostTools: true,
  mcpGating: true,
  mcpReadOnly: true,
  attachments: true,
  directImages: false,
  toolPictures: false,
  nativeTitleSync: false,
  ephemeralHelperMode: true,
  backgroundTasks: false,
  subagents: false,
  fork: false,
  rewind: false,
  compact: false,
  confinementModes: ['read-only', 'project-restricted', 'standard-local'] as const,
};

const standInDriver = {
  id: 'claude' as const,
  lifecycle: 'persistent' as const,
  capabilities,
  async openSession(spec: Record<string, unknown>) {
    trace.openCalls += 1;
    trace.lastSpec = {
      cwd: spec.cwd,
      confinement: spec.confinement,
      allowedRoots: spec.allowedRoots,
      protectedRoots: spec.protectedRoots,
      hostTools: spec.hostTools,
    };
    writeTrace();
    return {
      sessionId: String(spec.sessionId),
      provider: 'claude' as const,
      lifecycle: 'persistent' as const,
      visibility: spec.visibility as 'durable' | 'ephemeral-helper',
      capabilities,
      async dispatchTurn(input: { operationId: string; hostToolNames?: readonly string[]; metadata?: Record<string, unknown> }, sink: {
        emit: (e: { kind: 'text'; text: string }) => void;
        invokeHostTool?: (call: { callId: string; toolName: string; input: unknown }) => Promise<{ success: boolean; text: string }>;
      }) {
        trace.turnCalls += 1;
        const okTool = await sink.invokeHostTool!({ callId: 'c-ok', toolName: 'vault_read', input: { k: 1 } });
        const deniedTool = await sink.invokeHostTool!({ callId: 'c-no', toolName: 'unlisted_tool', input: {} });
        trace.allowedToolText = okTool.text;
        trace.deniedToolOk = deniedTool.success === false;
        writeTrace();
        const digest = typeof input.metadata?.policyEnvelopeDigest === 'string' ? input.metadata.policyEnvelopeDigest : 'missing';
        const text = 'STANDIN_ADMITTED:' + digest + ':' + okTool.text + ':denied=' + String(deniedTool.success);
        sink.emit({ kind: 'text', text });
        return {
          operationId: input.operationId,
          state: 'finished' as const,
          text,
          executionEnded: true,
          resourceState: 'resources_released' as const,
        };
      },
      async cancelTurn() {
        return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
      },
      async close() { /* noop */ },
    };
  },
};

async function main() {
  const server = new RuntimeHostServer({
    journalDir: ${JSON.stringify(standInJournalDir)},
    endpoint: ${JSON.stringify(standInEndpoint)},
    authToken: ${JSON.stringify(standInToken)},
    defaultDriversFailClosed: true,
    drivers: [standInDriver],
  });
  await server.start();
  process.stdout.write(JSON.stringify({ ready: true, endpoint: server.endpoint }) + '\\n');
  process.on('SIGTERM', () => { void server.close().finally(() => process.exit(0)); });
}
main().catch((err) => {
  process.stderr.write(String(err) + '\\n');
  process.exit(1);
});
`,
      'utf8',
    );

    const tsxUrl = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const child = spawn(process.execPath, ['--import', tsxUrl, standInScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    rawChildren.push(child);

    await new Promise<void>((resolve, reject) => {
      let buf = '';
      let errBuf = '';
      const timer = setTimeout(() => reject(new Error(`Stand-in host child timed out. stderr=${errBuf}`)), 15_000);
      timer.unref?.();
      child.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('"ready":true')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => { errBuf += chunk.toString('utf8'); });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Stand-in host child exited early (${String(code)}): ${errBuf}`));
      });
    });

    const sup = new SupervisedRuntimeHostClient({
      journalDir: standInJournalDir,
      attachExisting: { endpoint: standInEndpoint, authToken: standInToken },
    });
    supervisedClients.push(sup);
    await sup.start();

    const adapter = new ManagedRuntimeHostAdapter({ host: sup, allowedRoots: [workDir, otherDir] });
    const validEnvelope = buildPolicyEnvelope(makeBasePolicyInput(workDir, { hostTools: ['vault_read'] }));

    // 1. Missing policyEnvelope -> refused, zero driver effects.
    await expect(
      adapter.openSession({
        sessionId: 'sess-standin-1',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // 2. Tampered digest -> refused.
    await expect(
      adapter.openSession({
        sessionId: 'sess-standin-1',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
        policyEnvelope: { ...validEnvelope, envelopeDigest: 'a'.repeat(64) },
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // 3. Mismatched provider -> refused.
    const codexEnvelope = buildPolicyEnvelope(makeBasePolicyInput(workDir, { provider: 'codex' }));
    await expect(
      adapter.openSession({
        sessionId: 'sess-standin-1',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
        policyEnvelope: codexEnvelope,
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // 4. Mismatched cwd -> refused.
    const otherCwdEnvelope = buildPolicyEnvelope(makeBasePolicyInput(otherDir, { allowedRoots: [otherDir] }));
    await expect(
      adapter.openSession({
        sessionId: 'sess-standin-1',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
        policyEnvelope: otherCwdEnvelope,
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // 5. Mismatched confinement -> refused.
    const readonlyEnvelope = buildPolicyEnvelope(makeBasePolicyInput(workDir, { confinement: 'read-only' }));
    await expect(
      adapter.openSession({
        sessionId: 'sess-standin-1',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
        policyEnvelope: readonlyEnvelope,
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // Zero runtime effects on stand-in driver across all rejected attempts!
    expect(JSON.parse(fs.readFileSync(traceFile, 'utf8')).openCalls).toBe(0);

    // 6. Valid policyEnvelope -> ADMITTED, and requested extra root/tool MUST NOT widen bounds!
    const opened = await adapter.openSession({
      sessionId: 'sess-standin-1',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      allowedRoots: [workDir, otherDir],
      hostTools: ['vault_read', 'unlisted_tool'],
      policyEnvelope: validEnvelope,
    });
    expect(opened.open).toBe(true);
    expect(opened.policyEnvelopeDigest).toBe(validEnvelope.envelopeDigest);

    const traceAfterOpen = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as {
      openCalls: number;
      lastSpec: { allowedRoots: string[]; protectedRoots: string[]; hostTools: string[] };
    };
    expect(traceAfterOpen.openCalls).toBe(1);
    expect(traceAfterOpen.lastSpec.allowedRoots).toEqual([workDir]);
    expect(traceAfterOpen.lastSpec.protectedRoots).toContain(protectedDir);
    expect(traceAfterOpen.lastSpec.hostTools).toEqual(['vault_read']);

    // 7. dispatchSessionTurn without policyEnvelope -> refused!
    await expect(
      adapter.dispatchSessionTurn({
        operationId: 'op-turn-missing-env',
        orderingScope: 'scope-standin',
        sessionId: 'sess-standin-1',
        provider: 'claude',
        cwd: workDir,
        fencingEpoch: 1,
        text: 'hello',
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // 8. dispatchSessionTurn with valid policyEnvelope -> admitted, records digest only, enforces tool narrowing!
    const turnHandle = await adapter.dispatchSessionTurn(
      {
        operationId: 'op-turn-valid-env',
        orderingScope: 'scope-standin',
        sessionId: 'sess-standin-1',
        provider: 'claude',
        cwd: workDir,
        fencingEpoch: 1,
        text: 'run with policy',
        hostToolNames: ['vault_read', 'unlisted_tool'],
        policyEnvelope: validEnvelope,
      },
      {
        hostToolHandler: async (call) => ({ success: true, text: `tool:${call.toolName}` }),
      },
    );
    const turnResult = await turnHandle.result;
    expect(turnResult.resultState).toBe('succeeded');
    expect(turnResult.stdout).toContain(`STANDIN_ADMITTED:${validEnvelope.envelopeDigest}:tool:vault_read:denied=false`);

    const traceAfterTurn = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as {
      turnCalls: number;
      deniedToolOk: boolean;
      allowedToolText: string;
    };
    expect(traceAfterTurn.turnCalls).toBe(1);
    expect(traceAfterTurn.deniedToolOk).toBe(true);
    expect(traceAfterTurn.allowedToolText).toBe('tool:vault_read');

    const queried = await sup.queryOperation('op-turn-valid-env', 0);
    const acceptedEvt = queried.events?.find((e) => e.type === 'accepted');
    expect((acceptedEvt?.payload as Record<string, unknown>)?.policyEnvelopeDigest).toBe(validEnvelope.envelopeDigest);
    expect(JSON.stringify(queried.events)).not.toContain('apiKey');

    await sup.shutdown();
  }, 45_000);

  it('reclaims stale runtime-host.lock holding a live unrelated PID with mismatched createdAt/executable, refuses matching live lock, and detects recycled parent PID', async () => {
    const root = mkTemp('lattice-a2-lock-pidreuse-');
    const unrelatedProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000);'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    rawChildren.push(unrelatedProc);

    try {
      await new Promise<void>((resolve, reject) => {
        unrelatedProc.once('spawn', () => resolve());
        unrelatedProc.once('error', reject);
      });
      const liveUnrelatedPid = unrelatedProc.pid!;
      expect(liveUnrelatedPid).toBeGreaterThan(0);
      expect(isPidAlive(liveUnrelatedPid)).toBe(true);

      // 1. Stale JSON lock referencing a LIVE unrelated PID with mismatched createdAt/executable -> reclaimed on Windows!
      const staleDir = path.join(root, 'stale-reused-pid');
      fs.mkdirSync(staleDir, { recursive: true });
      const lockPath = path.join(staleDir, 'runtime-host.lock');
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: liveUnrelatedPid,
          createdAt: '11111111111111111',
          executable: process.platform === 'win32' ? 'C:\\Nonexistent\\stale-old-host.exe' : '/nonexistent/stale-old-host',
          acquiredAt: '2025-01-01T00:00:00.000Z',
        }),
        'utf8',
      );

      if (process.platform === 'win32') {
        const reclaimedServer = new RuntimeHostServer({
          journalDir: staleDir,
          processHostOptions: { backend: 'rust-broker-5b' },
        });
        servers.push(reclaimedServer);
        await reclaimedServer.start();

        const updatedLock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
          pid: number;
          createdAt?: string;
          executable?: string;
          acquiredAt?: string;
        };
        expect(updatedLock.pid).toBe(process.pid);
        expect(updatedLock.createdAt).toMatch(/^\d{1,20}$/);
        expect(updatedLock.executable?.toLowerCase()).toContain('node');
        expect(typeof updatedLock.acquiredAt).toBe('string');
        await reclaimedServer.close();
        expect(fs.existsSync(lockPath)).toBe(false);
      }

      // 2. Legacy bare-PID lock pointing to a dead PID is gracefully parsed and reclaimed.
      const legacyDir = path.join(root, 'legacy-bare-pid');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'runtime-host.lock'), '99999999\n', 'utf8');
      const legacyServer = new RuntimeHostServer({
        journalDir: legacyDir,
        processHostOptions: { backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid' },
      });
      servers.push(legacyServer);
      await legacyServer.start();
      await legacyServer.close();

      // 3. Matching LIVE runtime-host lock is STILL refused with HOST_LOCKED!
      const liveLockDir = path.join(root, 'live-host-lock');
      const liveSup = new SupervisedRuntimeHostClient({ journalDir: liveLockDir, backend: 'auto' });
      supervisedClients.push(liveSup);
      await liveSup.start();
      expect(liveSup.connected).toBe(true);

      const liveLockRaw = JSON.parse(fs.readFileSync(path.join(liveLockDir, 'runtime-host.lock'), 'utf8')) as {
        pid: number;
        createdAt?: string;
        executable?: string;
        acquiredAt?: string;
      };
      expect(liveLockRaw.pid).toBeGreaterThan(0);
      expect(typeof liveLockRaw.executable).toBe('string');
      expect(typeof liveLockRaw.acquiredAt).toBe('string');
      if (process.platform === 'win32') {
        expect(liveLockRaw.createdAt).toMatch(/^\d{1,20}$/);
      }

      const contender = new RuntimeHostServer({ journalDir: liveLockDir });
      await expect(contender.start()).rejects.toMatchObject({ code: 'HOST_LOCKED' });
      await liveSup.shutdown();

      // 4. On Windows, parent watchdog detects recycled parent PID via LATTICE_RUNTIME_HOST_PARENT_CREATED_AT / EXE!
      if (process.platform === 'win32') {
        const watchDir = path.join(root, 'parent-reuse-watch');
        const tsxUrl = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
        const hostFile = path.join(REPO_ROOT, 'server', 'runtime-host', 'host-process.ts');
        const watchHost = spawn(process.execPath, ['--import', tsxUrl, hostFile], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: {
            ...process.env,
            LATTICE_RUNTIME_HOST_ENDPOINT: `\\\\.\\pipe\\lattice-a2-watch-${process.pid}-${Date.now()}`,
            LATTICE_RUNTIME_HOST_AUTH: 'd'.repeat(64),
            LATTICE_RUNTIME_HOST_JOURNAL_DIR: watchDir,
            LATTICE_RUNTIME_HOST_DATA_DIR: watchDir,
            LATTICE_RUNTIME_HOST_BACKEND: 'auto',
            LATTICE_RUNTIME_HOST_PARENT_PID: String(liveUnrelatedPid),
            LATTICE_RUNTIME_HOST_PARENT_CREATED_AT: '11111111111111111',
            LATTICE_RUNTIME_HOST_PARENT_EXE: 'C:\\Nonexistent\\dead-parent.exe',
            LATTICE_RUNTIME_HOST_PARENT_POLL_MS: '80',
          },
        });
        rawChildren.push(watchHost);

        const exitedCleanly = await new Promise<number | null>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Parent-watch did not exit on recycled parent PID identity')), 15_000);
          timer.unref?.();
          watchHost.once('exit', (code) => {
            clearTimeout(timer);
            resolve(code);
          });
        });
        expect(exitedCleanly).toBe(0);
        // The live unrelated process was still alive the entire time — exit was triggered by createdAt/exe mismatch!
        expect(isPidAlive(liveUnrelatedPid)).toBe(true);
      }
    } finally {
      try { unrelatedProc.kill('SIGKILL'); } catch { /* already dead */ }
    }
  }, 45_000);

  it('quarantines ordering scopes on release_unconfirmed, blocks blind retry, and supports explicit operator clearQuarantinedScope', async () => {
    const root = mkTemp('lattice-a2-quarantine-');
    const journalDir = path.join(root, 'journal');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(workDir, { recursive: true });

    let spawnCount = 0;
    let releaseBehavior: 'detached' | 'released' = 'detached';
    const fallbackStubHost: ProcessHost = {
      async spawn(req) {
        spawnCount += 1;
        return {
          key: req.key,
          policy: {
            kind: 'turn_managed',
            onBrokerExit: 'survive_and_reclaim',
            onServiceExit: 'terminate_tree',
            cooperativeGraceMs: 1000,
            holdChildrenAfterNormalExit: true,
            maxOutputBytes: 1024,
            allowBreakaway: true,
            brokerReplaceable: true,
          },
          identity: Promise.resolve({ pid: 6000 + spawnCount, createdAtNs: '1000', executablePath: process.execPath }),
          exited: new Promise((resolve) => {
            setTimeout(() => resolve({ code: 0, signal: null, timedOut: false, stdout: `RUN_${spawnCount}\n`, stderr: '' }), 30);
          }),
          writeStdin() { /* noop */ },
          endStdin() { /* noop */ },
          async terminateTree() { return { result: 'ended', remaining: 0 }; },
          async release() { return releaseBehavior; },
        };
      },
      async inspect() { return { state: 'gone' }; },
      async terminate() { return { state: 'gone' }; },
      async terminateTree() { return { result: 'ended', remaining: 0 }; },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members() { return { attached: false, members: [] }; },
      async release() { return releaseBehavior; },
      health() { return { backend: 'powershell-fallback', ready: true }; },
      async shutdown() { /* noop */ },
    };

    const server = new RuntimeHostServer({ journalDir, processHost: fallbackStubHost });
    servers.push(server);
    await server.start();

    const sup = new SupervisedRuntimeHostClient({
      journalDir,
      attachExisting: { endpoint: server.endpoint, authToken: server.authToken },
    });
    supervisedClients.push(sup);
    await sup.start();

    const adapter = new ManagedRuntimeHostAdapter({ host: sup, allowedRoots: [workDir] });
    expect(adapter.listQuarantinedScopes()).toEqual([]);
    expect(sup.getSanitizedSummary().survivesServiceRestart).toBe(false);

    // 1. Run a turn on fallback backend where release() returns 'detached' -> resourceState: 'release_unconfirmed'.
    const h1 = await adapter.execute({
      operationId: 'op-q-1',
      orderingScope: 'scope-release-q',
      sessionId: 'sess-q-1',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '0'],
      cwd: workDir,
    });
    const res1 = await h1.result;
    expect(res1.resultState).toBe('succeeded');
    expect(res1.executionState).toBe('execution_ended');
    expect(res1.resourceState).toBe('release_unconfirmed');
    expect(spawnCount).toBe(1);

    // 2. Scope is now quarantined and inspectable on both adapter and supervised client.
    expect(adapter.listQuarantinedScopes()).toEqual(['scope-release-q']);
    expect(sup.listQuarantinedScopes()).toEqual(['scope-release-q']);
    expect(adapter.getSanitizedSummary().quarantinedScopeCount).toBe(1);
    expect(adapter.getSanitizedSummary().survivesServiceRestart).toBe(false);

    // 3. Blind retry on the quarantined scope is refused fail-closed without spawning!
    await expect(
      adapter.execute({
        operationId: 'op-q-2-blind-retry',
        orderingScope: 'scope-release-q',
        sessionId: 'sess-q-1',
        backend: 'claude',
        fencingEpoch: 2,
        executablePath: process.execPath,
        args: ['-e', '0'],
        cwd: workDir,
      }),
    ).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED', noRuntimeEffects: true });
    expect(spawnCount).toBe(1);

    // 4. Clearing without a reason is refused fail-closed.
    expect(() => adapter.clearQuarantinedScope('scope-release-q', '   ')).toThrowError(/reason/i);
    expect(adapter.listQuarantinedScopes()).toEqual(['scope-release-q']);

    // 5. Explicit operator clear succeeds and returns true; repeated clear returns false.
    expect(adapter.clearQuarantinedScope('scope-release-q', 'Operator verified zero lingering processes')).toBe(true);
    expect(adapter.listQuarantinedScopes()).toEqual([]);
    expect(sup.listQuarantinedScopes()).toEqual([]);
    expect(adapter.clearQuarantinedScope('scope-release-q', 'duplicate clear')).toBe(false);

    // 6. Subsequent turn after explicit operator clear proceeds cleanly.
    releaseBehavior = 'released';
    const h2 = await adapter.execute({
      operationId: 'op-q-3-after-clear',
      orderingScope: 'scope-release-q',
      sessionId: 'sess-q-1',
      backend: 'claude',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', '0'],
      cwd: workDir,
    });
    const res2 = await h2.result;
    expect(res2.resultState).toBe('succeeded');
    expect(res2.resourceState).toBe('resources_released');
    expect(spawnCount).toBe(2);
    expect(adapter.listQuarantinedScopes()).toEqual([]);
  }, 25_000);

  it('contains zero electron imports across server/runtime-host/ and server/providers/v3/host-policy-transport.ts', () => {
    const runtimeHostDir = path.join(REPO_ROOT, 'server', 'runtime-host');
    const runtimeHostFiles = fs
      .readdirSync(runtimeHostDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => path.join(runtimeHostDir, f));
    const policyFile = path.join(REPO_ROOT, 'server', 'providers', 'v3', 'host-policy-transport.ts');
    const targets = [...runtimeHostFiles, policyFile];

    expect(targets.length).toBeGreaterThanOrEqual(6);
    for (const file of targets) {
      const src = fs.readFileSync(file, 'utf8');
      expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
      expect(src).not.toMatch(/\brequire\(\s*['"]electron['"]\s*\)/);
      expect(src).not.toMatch(/\bimport\(\s*['"]electron['"]\s*\)/);
    }
  });
});
