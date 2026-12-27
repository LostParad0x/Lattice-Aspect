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
  COLAB_FEASIBILITY_RECORD,
  ComputeAllocationError,
  ComputeAllocationManager,
  ComputeConsumerBridge,
  FixtureComputeProvider,
  formatComputeAllocationStateLabel,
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

describe('WP-7 Stage 8 Preparation — Timers, Live Budget Metering, Crash Recovery, Guards & Gated Hooks', () => {
  let tmpDir: string;
  let db: LatticeDb;
  let nowMs: number;
  let provider: FixtureComputeProvider;
  let manager: ComputeAllocationManager;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp7-prep-'));
    nowMs = Date.parse('2026-12-06T12:00:00.000Z');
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
      budgetMeterIntervalMs: 500,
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

  it('arms an active TTL timer on provisioned allocations, auto-destroys on expiry, and leaves zero leaked timers on expiry/Stop/dispose', async () => {
    vi.useFakeTimers();

    const alloc = await provisionWithProposal(manager, {
      projectId: 'proj_timer',
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 10,
      budgetCapUsd: 1.0,
    });
    expect(alloc.state).toBe('ready');
    expect(manager.getActiveTimerCount()).toBeGreaterThan(0);

    // Advance virtual clock and timers past the 10-second TTL.
    nowMs += 10_500;
    await vi.advanceTimersByTimeAsync(10_500);
    await manager.flushPendingTeardowns();

    expect(manager.getAllocation(alloc.id)?.state).toBe('cleaned');
    expect(manager.getActiveTimerCount()).toBe(0);

    const events = manager.getEvents(alloc.id);
    expect(events.some((e) => e.toState === 'cleaning' && /time limit|expired/i.test(e.reason ?? ''))).toBe(true);

    // Provision a second allocation and Stop it explicitly -> cleans up & clears all timers.
    const alloc2 = await provisionWithProposal(manager, {
      projectId: 'proj_stop',
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 120,
      budgetCapUsd: 1.0,
    });
    expect(manager.getActiveTimerCount()).toBeGreaterThan(0);

    const stopped = await manager.stopAllocation(alloc2.id, 'Owner requested Stop');
    expect(stopped.state).toBe('cleaned');
    expect(manager.getActiveTimerCount()).toBe(0);

    // Provision a third allocation and dispose() -> clears all timers without leaking.
    await provisionWithProposal(manager, {
      projectId: 'proj_dispose',
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 120,
      budgetCapUsd: 1.0,
    });
    expect(manager.getActiveTimerCount()).toBeGreaterThan(0);
    manager.dispose();
    expect(manager.getActiveTimerCount()).toBe(0);
  });

  it('requires single-use owner-page approval proposal bound to previewed budget/TTL by default and enforces live budget metering mid-run', async () => {
    vi.useFakeTimers();
    const proposalMgr = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      budgetMeterIntervalMs: 500,
    });
    await proposalMgr.registerProvider(provider);

    try {
      // Preview shows budget + time limit BEFORE anything starts and mints single-use owner-page proposal token.
      const preview = await proposalMgr.previewLease(
        {
          projectId: 'proj_budget',
          driverId: 'fixture-local',
          ttlSeconds: 600,
          budgetCapUsd: 0.5,
        },
        { issueApprovalProposal: true },
      );
      expect(preview.available).toBe(true);
      expect(preview.ttlSeconds).toBe(600);
      expect(preview.maxDurationMs).toBe(600_000);
      expect(preview.budgetCapUsd).toBe(0.5);
      expect(preview.estimatedTotalUsd).toBeCloseTo(0.2, 4);
      expect(preview.ambientCredentialsMounted).toBe(0);
      expect(preview.approvalGatingModel).toBe('owner_page_single_use_ui_approval');
      expect(preview.ownerPageApprovalRequired).toBe(true);
      expect(preview.approvalProposalToken).toMatch(/^prop_/);
      expect(provider.listInstances()).toHaveLength(0);

      // Provisioning without approvalProposalToken fails closed (ON by default).
      await expect(
        proposalMgr.provisionAllocation({
          projectId: 'proj_budget',
          driverId: 'fixture-local',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 600,
          budgetCapUsd: 0.5,
        }),
      ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_REQUIRED' });

      // Tampering budgetCapUsd after preview fails closed.
      await expect(
        proposalMgr.provisionAllocation({
          projectId: 'proj_budget',
          driverId: 'fixture-local',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 600,
          budgetCapUsd: 5.0,
          approvalProposalToken: preview.approvalProposalToken,
        }),
      ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

      // Valid bound proposal token provisions cleanly.
      const alloc = await proposalMgr.provisionAllocation({
        projectId: 'proj_budget',
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 600,
        budgetCapUsd: 0.5,
        approvalProposalToken: preview.approvalProposalToken,
      });
      expect(alloc.state).toBe('ready');

      // Replaying the same single-use proposal token fails closed.
      await expect(
        proposalMgr.provisionAllocation({
          projectId: 'proj_budget',
          driverId: 'fixture-local',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 600,
          budgetCapUsd: 0.5,
          approvalProposalToken: preview.approvalProposalToken,
        }),
      ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

      // Live metering reflects elapsed spend while active.
      nowMs += 60_000;
      const midMeter = await proposalMgr.meterAllocation(alloc.id);
      expect(midMeter.accruedUsd).toBeGreaterThan(0);
      expect(midMeter.budgetCapUsd).toBe(0.5);
      expect(midMeter.budgetExceeded).toBe(false);

      // Simulate mid-run spend spike crossing budgetCapUsd -> periodic live meter triggers auto-destroy.
      provider.setFaults({ overrideMeteredUsd: 0.55 });
      await vi.advanceTimersByTimeAsync(600);
      await proposalMgr.flushPendingTeardowns();

      expect(proposalMgr.getAllocation(alloc.id)?.state).toBe('cleaned');
      expect(proposalMgr.getActiveTimerCount()).toBe(0);
      const events = proposalMgr.getEvents(alloc.id);
      expect(events.some((e) => e.toState === 'cleaning' && /budget/i.test(e.reason ?? ''))).toBe(true);
    } finally {
      proposalMgr.dispose();
    }
  });

  it('reconciles a crash mid-destroy across restart, labels unconfirmed teardown as "cleanup uncertain" (never done), and reconciles cleanly once confirmed', async () => {
    const alloc1 = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 600,
      budgetCapUsd: 1.0,
    });
    const alloc2 = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 600,
      budgetCapUsd: 1.0,
    });

    // Simulate process crash mid-destroy on alloc1 while alloc2 remains active & unexpired.
    db.rawDb.prepare("UPDATE compute_allocations SET state = 'cleaning' WHERE id = ?").run(alloc1.id);
    manager.dispose();
    db.close();

    // Restart with a fresh DB handle and fresh ComputeAllocationManager instance.
    db = LatticeDb.open(tmpDir, { now: () => new Date(nowMs) });
    manager = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      budgetMeterIntervalMs: 0,
    });
    await manager.registerProvider(provider);

    // Default startup reconciliation marks interrupted 'cleaning' conservatively as 'cleanup_uncertain'
    // and re-arms timers for surviving unexpired alloc2.
    const report = await manager.reconcileOnStartup(new Date(nowMs));
    expect(report.interruptedMarkedUncertainIds).toContain(alloc1.id);
    expect(report.rearmedTimerIds).toContain(alloc2.id);

    const rec1 = manager.getAllocation(alloc1.id)!;
    expect(rec1.state).toBe('cleanup_uncertain');
    expect(formatComputeAllocationStateLabel(rec1.state)).toBe('cleanup uncertain');
    expect(formatComputeAllocationStateLabel(rec1.state)).not.toMatch(/done|cleaned/i);

    // If destroy still cannot be confirmed, retry keeps it as 'cleanup_uncertain' (never done).
    provider.setFaults({ failDestroyUncertain: 'outcome' });
    const stillUncertain = await manager.retryUncertainCleanup(alloc1.id);
    expect(stillUncertain.state).toBe('cleanup_uncertain');
    expect(formatComputeAllocationStateLabel(stillUncertain.state)).toBe('cleanup uncertain');

    // Once provider recovers and confirms destroy, retry reconciles cleanly to 'cleaned'.
    provider.resetFaults();
    const cleaned = await manager.retryUncertainCleanup(alloc1.id);
    expect(cleaned.state).toBe('cleaned');

    // Cleanly stop surviving alloc2 and verify zero leaked timers.
    await manager.stopAllocation(alloc2.id);
    expect(manager.getActiveTimerCount()).toBe(0);
  });

  it('rejects vault paths, ~/.ssh, secret-store mounts, and secret env forwarding on both lease and job bundle, and verifies pulled artifact SHA-256 hashes', async () => {
    const vaultRoot = path.join(tmpDir, 'owner-vault');
    const dataRoot = path.join(tmpDir, 'app-data');

    const forbiddenMounts = [
      vaultRoot,
      path.join(vaultRoot, '03 - Projects'),
      '~/.ssh',
      '~/.ssh/id_ed25519',
      'C:\\Users\\you\\.ssh\\id_rsa',
      path.join(dataRoot, 'page.key'),
      path.join(dataRoot, 'voice', 'hermes-key.json'),
      'C:\\Temp\\secret-store\\tokens.json',
      '~/.claude/.credentials.json',
    ];

    for (const mountPath of forbiddenMounts) {
      await expect(
        manager.provisionAllocation({
          driverId: 'fixture-local',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 300,
          budgetCapUsd: 1.0,
          mounts: [mountPath],
        }),
      ).rejects.toMatchObject({ code: 'AMBIENT_CREDENTIALS_FORBIDDEN' });
    }

    const forbiddenEnvs: Array<Record<string, string>> = [
      { SSH_AUTH_SOCK: '/tmp/ssh-agent.sock' },
      { AGENTIC_OS_VAULT: vaultRoot },
      { ANTHROPIC_API_KEY: 'sk-ant-test-value' },
      { HF_TOKEN: 'hf_test_token' },
      { LATTICE_PAGE_KEY: 'some-key' },
      { WORK_DIR: path.join(vaultRoot, 'notes') },
      { KEY_PATH: '~/.ssh/id_ed25519' },
    ];

    for (const env of forbiddenEnvs) {
      await expect(
        manager.provisionAllocation({
          driverId: 'fixture-local',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 300,
          budgetCapUsd: 1.0,
          env,
        }),
      ).rejects.toMatchObject({ code: 'AMBIENT_CREDENTIALS_FORBIDDEN' });
    }

    const alloc = await provisionWithProposal(manager, {
      projectId: 'proj_guard',
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 600,
      budgetCapUsd: 1.0,
    });

    // Job bundle also rejects vault/SSH/secret mounts and env forwarding.
    await expect(
      manager.submitJob(alloc.id, {
        operationId: 'op_bad_mount',
        command: 'python',
        args: ['run.py'],
        files: [],
        mounts: ['~/.ssh'],
        timeoutSeconds: 30,
      }),
    ).rejects.toMatchObject({ code: 'AMBIENT_CREDENTIALS_FORBIDDEN' });

    await expect(
      manager.submitJob(alloc.id, {
        operationId: 'op_bad_env',
        command: 'python',
        args: ['run.py'],
        files: [],
        env: { OPENAI_API_KEY: 'sk-test' },
        timeoutSeconds: 30,
      }),
    ).rejects.toMatchObject({ code: 'AMBIENT_CREDENTIALS_FORBIDDEN' });

    // Valid fixture job + artifact SHA-256 verification (including expectedSha256ByPath mismatch detection).
    await manager.submitJob(alloc.id, {
      operationId: 'op_hash_ok',
      command: 'python',
      args: ['run.py'],
      files: [{ relativePath: 'run.py', sha256: sha256Of('print(1)\n'), sizeBytes: 9 }],
      timeoutSeconds: 30,
    });

    await expect(
      manager.pullArtifacts(alloc.id, 'op_hash_ok', {
        expectedSha256ByPath: { 'reports/op_hash_ok-result.json': '0'.repeat(64) },
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_HASH_MISMATCH' });

    const pulled = await manager.pullArtifacts(alloc.id, 'op_hash_ok');
    expect(pulled).toHaveLength(1);
    expect(pulled[0]!.record.sha256).toBe(createHash('sha256').update(pulled[0]!.bytes).digest('hex'));

    await manager.stopAllocation(alloc.id);
  });

  it('gates Creative Studio and Local AI Cockpit consumer hooks and loopback page-key-guarded HTTP routes behind LATTICE_NATIVE_COMPUTE (default OFF)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. Default OFF bridge exposes only local target and rejects ephemeral compute.
    const offBridge = new ComputeConsumerBridge({
      enabled: () => false,
      getManager: () => undefined,
    });
    expect(offBridge.isEnabled()).toBe(false);
    const offStudioTargets = await offBridge.createCreativeStudioConsumer().listTargets();
    expect(offStudioTargets).toEqual([
      expect.objectContaining({ targetId: 'local', kind: 'local' }),
    ]);
    await expect(
      offBridge.createLocalAiCockpitConsumer().previewInferenceCompute({
        driverId: 'fixture-local',
        modelRef: 'gemma-3-12b-q4',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
      }),
    ).rejects.toBeInstanceOf(ComputeAllocationError);

    // 2. HTTP routes are 404 COMPUTE_OFF when flag is OFF (default), and page-key-guarded when ON.
    const appDirOff = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp7-app-off-'));
    const appDirOn = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp7-app-on-'));
    const cfgOff = loadConfig({ dataDir: appDirOff, vaultPath: path.join(appDirOff, 'missing-vault'), port: 4871 });
    const cfgOn = loadConfig({ dataDir: appDirOn, vaultPath: path.join(appDirOn, 'missing-vault'), port: 4871 });
    const ctxOff = createContext(cfgOff, { seedReal: false, discoverVault: false });
    const appOff = createApp(ctxOff);
    const ctxOn = createContext(cfgOn, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { compute: true },
    });
    const appOn = createApp(ctxOn);

    try {
      await ctxOn.nativeHosts!.start();

      // Creative Studio computeTargets() stays local-only when OFF and surfaces fixture target when ON.
      const studioTargetsOff = await ctxOff.localMedia!.studio.computeTargets();
      expect(studioTargetsOff).toEqual([expect.objectContaining({ targetId: 'local', kind: 'local' })]);
      const studioTargetsOn = await ctxOn.localMedia!.studio.computeTargets();
      expect(studioTargetsOn.some((t) => t.kind === 'ephemeral-compute' && t.driverId === 'fixture-local')).toBe(true);

      const cookieOff = `${pageCookieName(4871)}=${ctxOff.page.key}`;
      const cookieOn = `${pageCookieName(4871)}=${ctxOn.page.key}`;

      // Default OFF -> 404 COMPUTE_OFF even with valid page key cookie.
      const resOff = await appOff.request('http://127.0.0.1:4871/api/compute/status', {
        headers: { cookie: cookieOff },
      });
      expect(resOff.status).toBe(404);
      const bodyOff = (await resOff.json()) as { code?: string };
      expect(bodyOff.code).toBe('COMPUTE_OFF');

      // Enabled ON without page key cookie -> 403 FORBIDDEN from originGuard.
      const resNoKey = await appOn.request('http://127.0.0.1:4871/api/compute/status');
      expect(resNoKey.status).toBe(403);

      const authHeaders = {
        cookie: cookieOn,
        'x-agentic-os-approval': ctxOn.orchestration.approvalToken,
        origin: 'http://127.0.0.1:4871',
        'content-type': 'application/json',
      };

      // Status + picker work with page key cookie.
      const resStatus = await appOn.request('http://127.0.0.1:4871/api/compute/status', {
        headers: { cookie: cookieOn },
      });
      expect(resStatus.status).toBe(200);
      const statusJson = (await resStatus.json()) as {
        status: { enabled: boolean; remoteInfraDeployed: boolean };
        colabFeasibility: { supportsHeadlessColabAuth: boolean; evaluationDocPath: string };
      };
      expect(statusJson.status.enabled).toBe(true);
      expect(statusJson.status.remoteInfraDeployed).toBe(false);
      expect(statusJson.colabFeasibility.supportsHeadlessColabAuth).toBe(false);
      expect(statusJson.colabFeasibility.evaluationDocPath).toBe('docs/native-architecture/COLAB-COMPUTE-EVALUATION.md');

      const resPicker = await appOn.request('http://127.0.0.1:4871/api/compute/picker?consumer=creative-studio', {
        headers: { cookie: cookieOn },
      });
      expect(resPicker.status).toBe(200);
      const pickerJson = (await resPicker.json()) as { options: Array<{ kind: string; driverId?: string }> };
      expect(pickerJson.options.some((o) => o.kind === 'ephemeral-compute' && o.driverId === 'fixture-local')).toBe(true);

      // POST without approval header is rejected 403.
      const resNoApproval = await appOn.request('http://127.0.0.1:4871/api/compute/preview', {
        method: 'POST',
        headers: {
          cookie: cookieOn,
          origin: 'http://127.0.0.1:4871',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 1.0 }),
      });
      expect(resNoApproval.status).toBe(403);

      // Preview -> returns single-use bound owner-page approval proposal token.
      const resPreview = await appOn.request('http://127.0.0.1:4871/api/compute/preview', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 1.0 }),
      });
      expect(resPreview.status).toBe(200);
      const previewJson = (await resPreview.json()) as {
        approvalGatingModel: string;
        approvalProposalToken: string;
        estimatedTotalUsd: number;
      };
      expect(previewJson.approvalGatingModel).toBe('owner_page_single_use_ui_approval');
      expect(previewJson.approvalProposalToken).toMatch(/^prop_/);

      // Provisioning without approvalProposalToken fails 403.
      const resNoProposal = await appOn.request('http://127.0.0.1:4871/api/compute/allocations', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 1.0 }),
      });
      expect(resNoProposal.status).toBe(403);

      // Provisioning WITH approvalProposalToken succeeds.
      const resAlloc = await appOn.request('http://127.0.0.1:4871/api/compute/allocations', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          driverId: 'fixture-local',
          ttlSeconds: 300,
          budgetCapUsd: 1.0,
          approvalProposalToken: previewJson.approvalProposalToken,
        }),
      });
      expect(resAlloc.status).toBe(201);
      const allocJson = (await resAlloc.json()) as { allocation: { id: string; state: string } };
      expect(allocJson.allocation.state).toBe('ready');

      // Creative Studio consumer hook runs a scoped job + returns SHA-256 verified artifact & live metering.
      const resStudioRun = await appOn.request('http://127.0.0.1:4871/api/compute/consumers/creative-studio/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          allocationId: allocJson.allocation.id,
          operationId: 'op_studio_001',
          recipeId: 'z-image-turbo',
          promptSummary: 'Sunset lighthouse diorama',
        }),
      });
      expect(resStudioRun.status).toBe(200);
      const studioRunJson = (await resStudioRun.json()) as {
        job: { exitCode: number };
        artifacts: Array<{ sha256: string; verified: boolean }>;
        metering: { allocationId: string; budgetCapUsd: number };
      };
      expect(studioRunJson.job.exitCode).toBe(0);
      expect(studioRunJson.artifacts[0]?.verified).toBe(true);
      expect(studioRunJson.metering.allocationId).toBe(allocJson.allocation.id);

      // Local AI Cockpit consumer hook runs a scoped inference task on the same allocation.
      const resLocalAiRun = await appOn.request('http://127.0.0.1:4871/api/compute/consumers/local-ai-cockpit/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          allocationId: allocJson.allocation.id,
          operationId: 'op_localai_001',
          modelRef: 'gemma-3-12b-q4',
          taskKind: 'eval',
        }),
      });
      expect(resLocalAiRun.status).toBe(200);
      const localAiRunJson = (await resLocalAiRun.json()) as {
        job: { exitCode: number };
        artifacts: Array<{ sha256: string; verified: boolean }>;
      };
      expect(localAiRunJson.job.exitCode).toBe(0);
      expect(localAiRunJson.artifacts[0]?.verified).toBe(true);

      // Stop destroys cleanly and clears all timers.
      const resStop = await appOn.request(`http://127.0.0.1:4871/api/compute/allocations/${allocJson.allocation.id}/stop`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ reason: 'Owner pressed Stop' }),
      });
      expect(resStop.status).toBe(200);
      const stopJson = (await resStop.json()) as { allocation: { state: string } };
      expect(stopJson.allocation.state).toBe('cleaned');
      expect(ctxOn.nativeHosts!.computeManager!.getActiveTimerCount()).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await ctxOn.nativeHosts?.stop();
      await ctxOff.nativeHosts?.stop();
      fs.rmSync(appDirOff, { recursive: true, force: true });
      fs.rmSync(appDirOn, { recursive: true, force: true });
    }
  });

  it.skip('links COLAB_FEASIBILITY_RECORD to the written evaluation doc with honest verified vs live-TOS separation', () => {
    const docRel = COLAB_FEASIBILITY_RECORD.evaluationDocPath;
    expect(docRel).toBe('docs/native-architecture/COLAB-COMPUTE-EVALUATION.md');
    const docAbs = path.resolve(process.cwd(), docRel);
    expect(fs.existsSync(docAbs)).toBe(true);
    const content = fs.readFileSync(docAbs, 'utf8');
    expect(content).toMatch(/supportsHeadlessColabAuth/i);
    expect(content).toMatch(/release is not blocked|does not block/i);
    expect(content).toMatch(/verified/i);
    expect(content).toMatch(/terms of service|tos/i);
  });
});
