import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, createContext } from '../app.js';
import { loadConfig } from '../config.js';
import { LatticeDb } from '../db/lattice-db.js';
import { pageCookieName } from '../lib/page-key.js';
import {
  assertZeroCredentialMountOrEnv,
  ComputeAllocationManager,
  FixtureComputeProvider,
  formatComputeAllocationStateLabel,
} from './index.js';

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('WP-7 Stage 8 Hardening — Owner-Page Single-Use Approval, Mount/Symlink Security, Mid-Run Metering, Local AI Cockpit Hook & Docs', () => {
  let tmpDir: string;
  let db: LatticeDb;
  let nowMs: number;
  let provider: FixtureComputeProvider;
  let manager: ComputeAllocationManager;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp7-harden-'));
    nowMs = Date.parse('2026-12-07T02:00:00.000Z');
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

  it('enforces single-use owner-approval proposals ON by default in ComputeAllocationManager (never off by default)', async () => {
    await expect(
      manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_REQUIRED' });
    expect(provider.listInstances()).toHaveLength(0);
  });

  it('binds single-use owner-page UI approval proposals to exact { provider, spec, maxDurationMs, budgetCap, mountAllowlist }, rejecting tampering, expiry, and replay', async () => {
    const seedIso = new Date(nowMs).toISOString();
    db.rawDb
      .prepare(
        `INSERT INTO agents(id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider, status, config_version, created_at, updated_at)
         VALUES ('agent_bind', 'agent-bind', 'Agent Bind', 180, 'test', '{}', 'standard', 'codex', 'active', 1, ?, ?)`,
      )
      .run(seedIso, seedIso);
    db.rawDb
      .prepare(
        `INSERT INTO execution_hosts(id, name, transport, endpoint, status, capabilities_json, created_at, updated_at)
         VALUES ('host_bind', 'Local Host', 'local_pipe', 'local://bind', 'online', '{}', ?, ?)`,
      )
      .run(seedIso, seedIso);
    db.rawDb
      .prepare(
        `INSERT INTO execution_sessions(id, agent_id, project_id, host_id, cwd, provider, mode, access, fencing_epoch, custody_state, state, agent_config_version, context_scope_hash, created_at, updated_at)
         VALUES ('sess_1', 'agent_bind', 'proj_bind', 'host_bind', ?, 'codex', 'structured_turn', 'read', 1, 'idle', 'idle', 1, 'hash_bind', ?, ?)`,
      )
      .run(tmpDir, seedIso, seedIso);

    const safeDirA = path.join(tmpDir, 'workspace-a');
    const safeDirB = path.join(tmpDir, 'workspace-b');
    fs.mkdirSync(safeDirA, { recursive: true });
    fs.mkdirSync(safeDirB, { recursive: true });

    const preview = await manager.previewLease({
      projectId: 'proj_bind',
      requestedBySessionId: 'sess_1',
      driverId: 'fixture-local',
      ttlSeconds: 300,
      maxDurationMs: 300_000,
      budgetCapUsd: 1.0,
      mountAllowlist: [safeDirA],
      spec: { workload: 'eval', profile: 'small' },
    });

    expect(preview.approvalGatingModel).toBe('owner_page_single_use_ui_approval');
    expect(preview.ownerPageApprovalRequired).toBe(true);
    expect(preview.maxDurationMs).toBe(300_000);
    expect(preview.mountAllowlist).toEqual([safeDirA]);
    expect(preview.approvalProposalToken).toMatch(/^prop_/);
    expect(typeof preview.approvalProposalExpiresAt).toBe('string');
    expect('clickConfirmationRequired' in (preview as unknown as Record<string, unknown>)).toBe(false);

    const token = preview.approvalProposalToken!;

    // Tampered mountAllowlist -> rejected
    await expect(
      manager.provisionAllocation({
        projectId: 'proj_bind',
        requestedBySessionId: 'sess_1',
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        maxDurationMs: 300_000,
        budgetCapUsd: 1.0,
        mountAllowlist: [safeDirA, safeDirB],
        spec: { workload: 'eval', profile: 'small' },
        approvalProposalToken: token,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

    // Tampered spec -> rejected
    await expect(
      manager.provisionAllocation({
        projectId: 'proj_bind',
        requestedBySessionId: 'sess_1',
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        maxDurationMs: 300_000,
        budgetCapUsd: 1.0,
        mountAllowlist: [safeDirA],
        spec: { workload: 'eval', profile: 'large' },
        approvalProposalToken: token,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

    // Tampered maxDurationMs / ttlSeconds -> rejected
    await expect(
      manager.provisionAllocation({
        projectId: 'proj_bind',
        requestedBySessionId: 'sess_1',
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 600,
        maxDurationMs: 600_000,
        budgetCapUsd: 1.0,
        mountAllowlist: [safeDirA],
        spec: { workload: 'eval', profile: 'small' },
        approvalProposalToken: token,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

    // Tampered budgetCap -> rejected
    await expect(
      manager.provisionAllocation({
        projectId: 'proj_bind',
        requestedBySessionId: 'sess_1',
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        maxDurationMs: 300_000,
        budgetCapUsd: 2.0,
        mountAllowlist: [safeDirA],
        spec: { workload: 'eval', profile: 'small' },
        approvalProposalToken: token,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

    // Exact match succeeds once
    const alloc = await manager.provisionAllocation({
      projectId: 'proj_bind',
      requestedBySessionId: 'sess_1',
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      maxDurationMs: 300_000,
      budgetCapUsd: 1.0,
      mountAllowlist: [safeDirA],
      spec: { workload: 'eval', profile: 'small' },
      approvalProposalToken: token,
    });
    expect(alloc.state).toBe('ready');

    // Replay of consumed token -> rejected
    await expect(
      manager.provisionAllocation({
        projectId: 'proj_bind',
        requestedBySessionId: 'sess_1',
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        maxDurationMs: 300_000,
        budgetCapUsd: 1.0,
        mountAllowlist: [safeDirA],
        spec: { workload: 'eval', profile: 'small' },
        approvalProposalToken: token,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

    // Expired proposal -> rejected
    const preview2 = await manager.previewLease({
      driverId: 'fixture-local',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });
    nowMs += 6 * 60_000;
    await expect(
      manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
        approvalProposalToken: preview2.approvalProposalToken,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });
  });

  it('rejects symlink/junction escapes, dot-dot traversals, ancestor dirs swallowing forbidden roots, and extended secret files in mountAllowlist', () => {
    const vaultRoot = path.join(tmpDir, 'owner-vault');
    const dataRoot = path.join(tmpDir, 'app-data');
    const fakeSshRoot = path.join(tmpDir, 'fake-home', '.ssh');
    const safeWork = path.join(tmpDir, 'safe-work');
    fs.mkdirSync(vaultRoot, { recursive: true });
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(fakeSshRoot, { recursive: true });
    fs.mkdirSync(safeWork, { recursive: true });

    const roots = { vaultPath: vaultRoot, dataDir: dataRoot };

    // 1. Dot-dot traversal escaping safe-work into owner-vault
    expect(() =>
      assertZeroCredentialMountOrEnv({ mountAllowlist: [path.join(safeWork, '..', 'owner-vault')] }, roots),
    ).toThrow(/forbidden|protected|vault/i);

    // 2. Symlink / junction inside safe-work pointing to owner-vault, app-data, and .ssh
    const linkToVault = path.join(safeWork, 'link-vault');
    const linkToData = path.join(safeWork, 'link-data');
    const linkToSsh = path.join(safeWork, 'link-ssh');
    fs.symlinkSync(vaultRoot, linkToVault, 'junction');
    fs.symlinkSync(dataRoot, linkToData, 'junction');
    fs.symlinkSync(fakeSshRoot, linkToSsh, 'junction');

    expect(() =>
      assertZeroCredentialMountOrEnv({ mountAllowlist: [linkToVault] }, roots),
    ).toThrow(/forbidden|protected|vault/i);

    expect(() =>
      assertZeroCredentialMountOrEnv({ mountAllowlist: [path.join(linkToData, 'page.key')] }, roots),
    ).toThrow(/forbidden|protected|vault|credential/i);

    expect(() =>
      assertZeroCredentialMountOrEnv({ mountAllowlist: [linkToSsh] }, roots),
    ).toThrow(/forbidden|protected|ssh|credential|symlink/i);

    // 3. Ancestor directory swallowing vaultRoot / dataRoot / home directory
    expect(() =>
      assertZeroCredentialMountOrEnv({ mountAllowlist: [tmpDir] }, roots),
    ).toThrow(/forbidden|protected|vault/i);

    expect(() =>
      assertZeroCredentialMountOrEnv({ mountAllowlist: [os.homedir()] }, roots),
    ).toThrow(/forbidden|protected|vault|credential|home/i);

    // 4. Extended credential/secret-bearing files covered by looksLikeSecretPath
    for (const secretPath of [
      path.join(safeWork, '.aws', 'credentials'),
      path.join(safeWork, '.npmrc'),
      path.join(safeWork, 'service-account.json'),
      path.join(safeWork, 'token.json'),
      '~/.claude',
      '~/.codex',
      '~/.ssh',
    ]) {
      expect(() =>
        assertZeroCredentialMountOrEnv({ mountAllowlist: [secretPath] }, roots),
      ).toThrow(/forbidden|protected|credential|secret|ssh/i);
    }

    // 5. Legitimate safe workspace directory is still allowed
    expect(() =>
      assertZeroCredentialMountOrEnv({ mountAllowlist: [safeWork] }, roots),
    ).not.toThrow();
  });

  it('destroys mid-execution when live budget is exhausted while running, rejects missing expected artifacts, and preserves cleanup_uncertain across restart', async () => {
    vi.useFakeTimers();

    const preview = await manager.previewLease({
      driverId: 'fixture-local',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
    });
    const alloc = await manager.provisionAllocation({
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 0.5,
      approvalProposalToken: preview.approvalProposalToken,
    });

    // Verify missing expected artifact fails closed with ARTIFACT_HASH_MISMATCH
    await manager.submitJob(alloc.id, {
      operationId: 'op_integrity_1',
      command: 'python',
      args: ['run.py'],
      files: [{ relativePath: 'run.py', sha256: sha256Of('print(1)\n'), sizeBytes: 9 }],
      timeoutSeconds: 30,
    });
    await expect(
      manager.pullArtifacts(alloc.id, 'op_integrity_1', {
        expectedSha256ByPath: { 'reports/missing-artifact.json': sha256Of('missing') },
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_HASH_MISMATCH' });

    // Prove mid-execution live budget exhaustion destroys the allocation WHILE state === 'running'
    let releaseJob: (() => void) | undefined;
    let jobEnteredRunning: (() => void) | undefined;
    const enteredPromise = new Promise<void>((resolve) => { jobEnteredRunning = resolve; });
    const jobGate = new Promise<void>((resolve) => { releaseJob = resolve; });

    provider.setFaults({
      onJobExecution: async () => {
        jobEnteredRunning?.();
        await jobGate;
      },
    });

    const runningJobPromise = manager.submitJob(alloc.id, {
      operationId: 'op_midrun_budget',
      command: 'python',
      args: ['long_train.py'],
      files: [],
      timeoutSeconds: 120,
    });
    // Attach rejection handler immediately so mid-execution teardown rejection never triggers unhandledRejection.
    const settledJobPromise = runningJobPromise.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    await enteredPromise;
    expect(manager.getAllocation(alloc.id)?.state).toBe('running');

    // Exhaust budget while the job is actively executing -> live meter timer auto-destroys!
    provider.setFaults({ overrideMeteredUsd: 0.75 });
    await vi.advanceTimersByTimeAsync(300);
    await manager.flushPendingTeardowns();

    expect(manager.getAllocation(alloc.id)?.state).toBe('cleaned');
    expect(manager.getActiveTimerCount()).toBe(0);
    expect(provider.getInstance(alloc.externalInstanceRef!)?.state).toBe('destroyed');
    const events = manager.getEvents(alloc.id);
    expect(events.some((e) => e.fromState === 'running' && e.toState === 'cleaning' && /budget/i.test(e.reason ?? ''))).toBe(true);

    // Release the paused fixture job; it observes the mid-execution teardown cleanly and never resurrects the allocation.
    releaseJob?.();
    const jobOutcome = await settledJobPromise;
    expect(jobOutcome.ok).toBe(false);
    expect(manager.getAllocation(alloc.id)?.state).toBe('cleaned');

    // Provision a second allocation and prove crash cleanup startup reconciliation preserves 'cleanup_uncertain'
    provider.resetFaults();
    const preview2 = await manager.previewLease({
      driverId: 'fixture-local',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });
    const alloc2 = await manager.provisionAllocation({
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
      approvalProposalToken: preview2.approvalProposalToken,
    });
    provider.setFaults({ failDestroyUncertain: 'outcome' });
    const uncertain = await manager.destroyAllocation(alloc2.id, 'Forced uncertain teardown');
    expect(uncertain.state).toBe('cleanup_uncertain');
    expect(formatComputeAllocationStateLabel(uncertain.state)).toBe('cleanup uncertain');
    expect(formatComputeAllocationStateLabel(uncertain.state)).not.toMatch(/destroyed|cleaned|done/i);

    const report = await manager.reconcileOnStartup(new Date(nowMs));
    expect(report.expiredCleanedIds).not.toContain(alloc2.id);
    expect(manager.getAllocation(alloc2.id)?.state).toBe('cleanup_uncertain');
  });

  it('exposes gated Local AI Cockpit computeTargets() on LaunchProfiles and enforces HTTP origin/approval/bound-proposal checks with zero fetch calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const appDirOff = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp7-localai-off-'));
    const appDirOn = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp7-localai-on-'));
    const safeMountRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp7-safe-mounts-'));
    const cfgOff = loadConfig({ dataDir: appDirOff, vaultPath: path.join(appDirOff, 'missing-vault'), port: 4871 });
    const cfgOn = loadConfig({ dataDir: appDirOn, vaultPath: path.join(appDirOn, 'missing-vault'), port: 4871 });
    const ctxOff = createContext(cfgOff, { seedReal: false, discoverVault: false });
    const ctxOn = createContext(cfgOn, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { compute: true },
    });
    const appOn = createApp(ctxOn);

    try {
      await ctxOn.nativeHosts!.start();

      // Local AI Cockpit gated hook on LaunchProfiles
      const targetsOff = await ctxOff.localProfiles!.computeTargets();
      expect(targetsOff).toEqual([expect.objectContaining({ targetId: 'local', kind: 'local' })]);
      const targetsOn = await ctxOn.localProfiles!.computeTargets();
      expect(targetsOn.some((t) => t.kind === 'ephemeral-compute' && t.driverId === 'fixture-local')).toBe(true);

      // HTTP route enforces trusted Origin + approval header + single-use bound proposal with mountAllowlist & spec
      const cookieOn = `${pageCookieName(4871)}=${ctxOn.page.key}`;
      const authHeaders = {
        cookie: cookieOn,
        'x-agentic-os-approval': ctxOn.orchestration.approvalToken,
        origin: 'http://127.0.0.1:4871',
        'content-type': 'application/json',
      };

      // Untrusted origin -> 403
      const resBadOrigin = await appOn.request('http://127.0.0.1:4871/api/compute/preview', {
        method: 'POST',
        headers: {
          cookie: cookieOn,
          'x-agentic-os-approval': ctxOn.orchestration.approvalToken,
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ provider: 'fixture-local', maxDurationMs: 300_000, budgetCap: 1.0 }),
      });
      expect(resBadOrigin.status).toBe(403);

      const safeWork = path.join(safeMountRoot, 'safe-mount');
      const safeOther = path.join(safeMountRoot, 'other-mount');
      fs.mkdirSync(safeWork, { recursive: true });
      fs.mkdirSync(safeOther, { recursive: true });

      const resPreview = await appOn.request('http://127.0.0.1:4871/api/compute/preview', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          provider: 'fixture-local',
          maxDurationMs: 300_000,
          budgetCap: 1.0,
          mountAllowlist: [safeWork],
          spec: { workload: 'benchmark', modelRef: 'gemma-3-12b-q4' },
        }),
      });
      expect(resPreview.status).toBe(200);
      const previewJson = (await resPreview.json()) as Record<string, unknown>;
      expect(previewJson.approvalGatingModel).toBe('owner_page_single_use_ui_approval');
      expect(String(previewJson.approvalProposalToken)).toMatch(/^prop_/);

      // Missing x-agentic-os-approval header on provision -> 403
      const resNoApproval = await appOn.request('http://127.0.0.1:4871/api/compute/allocations', {
        method: 'POST',
        headers: {
          cookie: cookieOn,
          origin: 'http://127.0.0.1:4871',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          provider: 'fixture-local',
          maxDurationMs: 300_000,
          budgetCap: 1.0,
          mountAllowlist: [safeWork],
          spec: { workload: 'benchmark', modelRef: 'gemma-3-12b-q4' },
          approvalProposalToken: previewJson.approvalProposalToken,
        }),
      });
      expect(resNoApproval.status).toBe(403);

      // Tampering mountAllowlist over HTTP -> 403
      const resTampered = await appOn.request('http://127.0.0.1:4871/api/compute/allocations', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          provider: 'fixture-local',
          maxDurationMs: 300_000,
          budgetCap: 1.0,
          mountAllowlist: [safeOther],
          spec: { workload: 'benchmark', modelRef: 'gemma-3-12b-q4' },
          approvalProposalToken: previewJson.approvalProposalToken,
        }),
      });
      expect(resTampered.status).toBe(403);

      // Exact match over HTTP -> 201
      const resOk = await appOn.request('http://127.0.0.1:4871/api/compute/allocations', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          provider: 'fixture-local',
          maxDurationMs: 300_000,
          budgetCap: 1.0,
          mountAllowlist: [safeWork],
          spec: { workload: 'benchmark', modelRef: 'gemma-3-12b-q4' },
          approvalProposalToken: previewJson.approvalProposalToken,
        }),
      });
      expect(resOk.status).toBe(201);

      // Replay over HTTP -> 403
      const resReplay = await appOn.request('http://127.0.0.1:4871/api/compute/allocations', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          provider: 'fixture-local',
          maxDurationMs: 300_000,
          budgetCap: 1.0,
          mountAllowlist: [safeWork],
          spec: { workload: 'benchmark', modelRef: 'gemma-3-12b-q4' },
          approvalProposalToken: previewJson.approvalProposalToken,
        }),
      });
      expect(resReplay.status).toBe(403);

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await ctxOn.nativeHosts?.stop();
      await ctxOff.nativeHosts?.stop();
      fs.rmSync(appDirOff, { recursive: true, force: true });
      fs.rmSync(appDirOn, { recursive: true, force: true });
      fs.rmSync(safeMountRoot, { recursive: true, force: true });
    }
  });

  it.skip('keeps truthful Colab API/licensing/ToS evaluation and provides R14-gated Docker + cloud validation runbook', () => {
    const colabPath = path.resolve(process.cwd(), 'docs/native-architecture/COLAB-COMPUTE-EVALUATION.md');
    const colabText = fs.readFileSync(colabPath, 'utf8');
    expect(colabText).toMatch(/licens/i);
    expect(colabText).toMatch(/Amendment 6|§8/i);
    expect(colabText).not.toMatch(/explicit confirmation click/i);

    const procPath = path.resolve(process.cwd(), 'docs/native-architecture/wp7/DOCKER-AND-CLOUD-VALIDATION-PROCEDURE.md');
    expect(fs.existsSync(procPath)).toBe(true);
    const procText = fs.readFileSync(procPath, 'utf8');
    expect(procText).toMatch(/R14/);
    expect(procText).toMatch(/Docker Desktop/i);
    expect(procText).toMatch(/cloud provider/i);
    expect(procText).toMatch(/owner-page single-use UI approval gating/i);
  });
});
