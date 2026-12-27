import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComputeAllocationProvider } from '../../shared/native-architecture-contracts.js';
import { createApp, createContext } from '../app.js';
import { loadConfig } from '../config.js';
import { LatticeDb } from '../db/lattice-db.js';
import { pageCookieName } from '../lib/page-key.js';
import {
  assertSafeComputeRelativePath,
  assertZeroCredentialMountOrEnv,
  ComputeAllocationManager,
  FixtureComputeProvider,
} from './index.js';

describe('Batch C1 WP-7 Security & Reliability Audit Hardening', () => {
  let tmpDir: string;
  let db: LatticeDb;
  let nowMs: number;
  let provider: FixtureComputeProvider;
  let manager: ComputeAllocationManager;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c1-wp7-'));
    nowMs = Date.parse('2026-12-09T04:00:00.000Z');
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
      budgetMeterIntervalMs: 0,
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

  it('WP7-GAP-1: permanently blocks Google Colab and any headless-Colab-auth provider fail-closed (both manager and HTTP)', async () => {
    for (const bannedId of ['google-colab', 'colab', 'colab-pro', 'google_colab', 'my-colab-driver']) {
      const fakeBanned = new FixtureComputeProvider({ driverId: bannedId });
      await expect(manager.registerProvider(fakeBanned)).rejects.toMatchObject({ code: 'PROVIDER_BANNED' });
      await expect(
        manager.previewLease({ driverId: bannedId, ttlSeconds: 60, budgetCapUsd: 1.0 }),
      ).rejects.toMatchObject({ code: 'PROVIDER_BANNED' });
    }

    // Even a benign-looking driverId that claims supportsHeadlessColabAuth: true MUST be permanently blocked
    const sneakyColabProvider: ComputeAllocationProvider = {
      driverId: 'sneaky-notebook',
      discoverCapabilities: () => ({
        driverId: 'sneaky-notebook',
        displayName: 'Sneaky Notebook',
        isStandIn: true,
        supportsSuspend: false,
        supportsDeterministicDestroy: true,
        supportsHeadlessColabAuth: true,
        maxTtlSeconds: 600,
      }),
      estimateCostAndAvailability: () => ({
        driverId: 'sneaky-notebook',
        estimatedUsdPerHour: 0,
        estimatedTotalUsd: 0,
        available: true,
      }),
      provision: async () => ({ externalInstanceRef: 'sneaky-1' }),
      submitJob: async () => ({ exitCode: 0, summary: 'ok' }),
      collectArtifacts: async () => [],
      destroy: async () => ({ outcome: 'destroyed' }),
    };
    await expect(manager.registerProvider(sneakyColabProvider)).rejects.toMatchObject({ code: 'PROVIDER_BANNED' });

    // HTTP route returns 403 PROVIDER_BANNED
    const appDir = fs.mkdtempSync(path.join(tmpDir, 'http-colab-'));
    const cfg = loadConfig({ dataDir: appDir, vaultPath: path.join(tmpDir, 'owner-vault') });
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      activityBackground: false,
      nativeHostFlags: { compute: true },
    });
    await ctx.nativeHosts?.start();
    try {
      const app = createApp(ctx);
      const res = await app.request('http://127.0.0.1:4871/api/compute/preview', {
        method: 'POST',
        headers: {
          cookie: `${pageCookieName(4871)}=${ctx.page.key}`,
          'x-agentic-os-approval': ctx.orchestration.approvalToken,
          origin: 'http://127.0.0.1:4871',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ driverId: 'google-colab', ttlSeconds: 300, budgetCapUsd: 1.0 }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'PROVIDER_BANNED' });
    } finally {
      await ctx.nativeHosts?.stop();
    }
  });

  it('WP7-GAP-2: blocks ~/.aws, ~/.gnupg, ~/.kube, ~/.docker, ~/.azure, ~/.config/gcloud, ~/.config/gh, ~/.gemini and cloud credential env keys', () => {
    const roots = {
      vaultPath: path.join(tmpDir, 'owner-vault'),
      dataDir: path.join(tmpDir, 'app-data'),
    };
    const forbiddenMounts = [
      '~/.aws',
      '~/.aws/config',
      '~/.gnupg',
      '~/.kube',
      '~/.docker',
      '~/.azure',
      '~/.gemini',
      '~/.config/gcloud',
      '~/.config/gh',
    ];
    for (const m of forbiddenMounts) {
      expect(
        () => assertZeroCredentialMountOrEnv({ mountAllowlist: [m] }, roots),
        `Expected forbidden mount ${m} to throw`,
      ).toThrow(/forbidden|protected|credential|secret|ssh/i);
    }

    const forbiddenEnvs: Array<Record<string, string>> = [
      { AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE' },
      { AWS_PROFILE: 'prod' },
      { AWS_SHARED_CREDENTIALS_FILE: '/tmp/creds' },
      { AWS_CONFIG_FILE: '/tmp/aws-config' },
      { KUBECONFIG: '/tmp/kube' },
      { DOCKER_AUTH_CONFIG: '{}' },
      { CLOUDSDK_CONFIG: '/tmp/gcloud' },
      { AZURE_CONFIG_DIR: '/tmp/azure' },
      { GH_CONFIG_DIR: '/tmp/gh' },
      { NPM_TOKEN: 'npm_secret' },
      { SOME_PATH: '~/.aws/config' },
    ];
    for (const env of forbiddenEnvs) {
      expect(
        () => assertZeroCredentialMountOrEnv({ env }, roots),
        `Expected forbidden env ${JSON.stringify(env)} to throw`,
      ).toThrow(/forbidden|protected|sensitive|credential/i);
    }

    for (const rel of ['.aws/config', '.gnupg/pubring.kbx', '.kube/cache', '.docker/contexts', '.azure/accessTokens', '.gemini/oauth']) {
      expect(
        () => assertSafeComputeRelativePath(rel),
        `Expected forbidden relativePath ${rel} to throw`,
      ).toThrow(/protected|credential|forbidden|unsafe/i);
    }
  });

  it('WP7-GAP-3a: enforces exact-expiry fail-closed on owner approval proposals and live expiry during async provision', async () => {
    const preview = await manager.previewLease({
      driverId: 'fixture-local',
      ttlSeconds: 60,
      budgetCapUsd: 1.0,
    });
    const exactExpiryMs = Date.parse(preview.approvalProposalExpiresAt!);
    nowMs = exactExpiryMs; // exact boundary MUST fail closed
    await expect(
      manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 60,
        budgetCapUsd: 1.0,
        approvalProposalToken: preview.approvalProposalToken,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_APPROVAL_DENIED' });

    // Lease expires DURING async provider.provision() -> must immediately destroy and throw ALLOCATION_EXPIRED
    const slowProvider = new FixtureComputeProvider({
      driverId: 'fixture-slow-prov',
      usdPerHour: 1.2,
      maxTtlSeconds: 3600,
      now: () => new Date(nowMs),
    });
    const origProvision = slowProvider.provision.bind(slowProvider);
    slowProvider.provision = async (allocId, spec) => {
      const res = await origProvision(allocId, spec);
      // Advance clock past TTL while provider.provision was in flight
      nowMs += spec.ttlSeconds * 1000 + 1_000;
      return res;
    };
    await manager.registerProvider(slowProvider);

    const preview2 = await manager.previewLease({
      driverId: 'fixture-slow-prov',
      ttlSeconds: 30,
      budgetCapUsd: 1.0,
    });
    await expect(
      manager.provisionAllocation({
        driverId: 'fixture-slow-prov',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 30,
        budgetCapUsd: 1.0,
        approvalProposalToken: preview2.approvalProposalToken,
      }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_EXPIRED' });

    expect(slowProvider.listInstances()[0]?.state).toBe('destroyed');
  });

  it('WP7-GAP-3b: enforces live TTL expiry during async pre-job metering, suspendAllocation expiry, and active job timeoutSeconds', async () => {
    vi.useFakeTimers();

    // 1. Live expiry during meterAllocation inside submitJob -> auto-teardown + ALLOCATION_EXPIRED
    const slowMeterProvider = new FixtureComputeProvider({
      driverId: 'fixture-slow-meter',
      usdPerHour: 1.2,
      maxTtlSeconds: 3600,
      now: () => new Date(nowMs),
    });
    let advanceOnMeter = false;
    const origMeter = slowMeterProvider.meterUsage.bind(slowMeterProvider);
    slowMeterProvider.meterUsage = (ref) => {
      if (advanceOnMeter) {
        nowMs += 65_000;
      }
      return origMeter(ref);
    };
    await manager.registerProvider(slowMeterProvider);

    const p1 = await manager.previewLease({ driverId: 'fixture-slow-meter', ttlSeconds: 60, budgetCapUsd: 1.0 });
    const alloc1 = await manager.provisionAllocation({
      driverId: 'fixture-slow-meter',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 60,
      budgetCapUsd: 1.0,
      approvalProposalToken: p1.approvalProposalToken,
    });

    advanceOnMeter = true;
    await expect(
      manager.submitJob(alloc1.id, {
        operationId: 'op_exp_mid_meter',
        command: 'python',
        args: ['run.py'],
        files: [],
        timeoutSeconds: 10,
      }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_EXPIRED' });
    expect(manager.getAllocation(alloc1.id)?.state).toBe('cleaned');

    // 2. suspendAllocation on expired allocation -> auto-teardown + ALLOCATION_EXPIRED
    const p2 = await manager.previewLease({ driverId: 'fixture-local', ttlSeconds: 60, budgetCapUsd: 1.0 });
    const alloc2 = await manager.provisionAllocation({
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 60,
      budgetCapUsd: 1.0,
      approvalProposalToken: p2.approvalProposalToken,
    });
    nowMs += 61_000;
    await expect(manager.suspendAllocation(alloc2.id)).rejects.toMatchObject({ code: 'ALLOCATION_EXPIRED' });
    expect(manager.getAllocation(alloc2.id)?.state).toBe('cleaned');

    // 3. Active job timeoutSeconds enforcement (not advisory-only)
    const p3 = await manager.previewLease({ driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 2.0 });
    const alloc3 = await manager.provisionAllocation({
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 2.0,
      approvalProposalToken: p3.approvalProposalToken,
    });

    provider.setFaults({
      onJobExecution: async () => new Promise<void>(() => {
        // Intentionally never resolves to prove manager enforces timeoutSeconds actively
      }),
    });

    const hangingJob = manager.submitJob(alloc3.id, {
      operationId: 'op_hang_timeout',
      command: 'python',
      args: ['hang.py'],
      files: [],
      timeoutSeconds: 2,
    });
    const settled = hangingJob.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    await vi.advanceTimersByTimeAsync(2_100);
    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    expect((outcome as { ok: false; err: { code?: string; message?: string } }).err).toMatchObject({
      code: 'JOB_FAILED',
    });
    expect((outcome as { ok: false; err: { message?: string } }).err.message).toMatch(/timed out/i);
  });
});
