import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import { pageCookieName } from '../lib/page-key.js';
import { RECIPES } from '../../shared/local-media-recipes.js';
import { FixtureComputeProvider } from './index.js';

function headersFor(ctx: AppContext) {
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

describe('WP-7 Actual Creative Studio & Local AI Cockpit Compute Allocation Consumers', () => {
  let tmpDir: string;
  const contexts: AppContext[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp7-consumers-'));
  });

  afterEach(async () => {
    for (const ctx of contexts.splice(0)) {
      try { await ctx.nativeHosts?.stop(); } catch { /* ignore */ }
      try { await ctx.localMedia?.shutdown(); } catch { /* ignore */ }
      try { await ctx.localProfiles?.shutdown(); } catch { /* ignore */ }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function buildTestApp(computeEnabled: boolean) {
    const dataDir = path.join(tmpDir, computeEnabled ? 'data-on' : 'data-off');
    fs.mkdirSync(dataDir, { recursive: true });
    const cfg = loadConfig({ dataDir, vaultPath: path.join(tmpDir, 'owner-vault') });
    cfg.modules = { ...cfg.modules, 'local-models': true, 'local-media': true };
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      activityBackground: false,
      nativeHostFlags: { compute: computeEnabled },
    });
    contexts.push(ctx);
    await ctx.nativeHosts?.start();
    const app = createApp(ctx);
    return { ctx, app };
  }

  it('keeps Creative Studio and Local AI Cockpit strictly local-only and fails closed when compute switch is OFF', async () => {
    const { ctx, app } = await buildTestApp(false);
    const readHeaders = readHeadersFor(ctx);
    const postHeaders = headersFor(ctx);
    const recipe = RECIPES[0]!;

    // Creative Studio targets: local only
    const csTargetsRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/targets', {
      headers: readHeaders,
    });
    expect(csTargetsRes.status).toBe(200);
    const csTargets = (await csTargetsRes.json()) as { enabled: boolean; targets: Array<{ targetId: string }> };
    expect(csTargets.enabled).toBe(false);
    expect(csTargets.targets).toHaveLength(1);
    expect(csTargets.targets[0]?.targetId).toBe('local');

    // Creative Studio preview & create on compute fail closed
    const csPreviewOff = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ recipe: recipe.id, driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 1.0 }),
    });
    expect(csPreviewOff.status).toBe(503);

    const csCreateOff = await app.request('http://127.0.0.1:4871/api/local-media/studio/create', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        values: { prompt: 'Test prompt' },
        compute: { targetId: 'compute:fixture-local', driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 1.0 },
      }),
    });
    expect(csCreateOff.status).toBe(503);

    // Local AI Cockpit targets: local only
    const laTargetsRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/targets', {
      headers: readHeaders,
    });
    expect(laTargetsRes.status).toBe(200);
    const laTargets = (await laTargetsRes.json()) as { enabled: boolean; targets: Array<{ targetId: string }>; runs: unknown[] };
    expect(laTargets.enabled).toBe(false);
    expect(laTargets.targets).toHaveLength(1);
    expect(laTargets.targets[0]?.targetId).toBe('local');
    expect(laTargets.runs).toEqual([]);

    // Local AI Cockpit preview & run fail closed while local profiles route still works cleanly
    const laRunOff = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/run', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ modelRef: 'gemma-3-12b-q4', taskKind: 'eval', driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 1.0 }),
    });
    expect(laRunOff.status).toBe(503);

    const profilesRes = await app.request('http://127.0.0.1:4871/api/local/profiles', { headers: readHeaders });
    expect(profilesRes.status).toBe(200);
  });

  it('executes Creative Studio end-to-end through /api/local-media/studio/create with single-use approval, rejecting missing/tampered/replayed tokens and ambient credentials', async () => {
    const { ctx, app } = await buildTestApp(true);
    const readHeaders = readHeadersFor(ctx);
    const postHeaders = headersFor(ctx);
    const recipe = RECIPES.find((r) => r.kind === 'image') ?? RECIPES[0]!;

    // 1) Targets include local + fixture-local stand-in
    const targetsRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/targets', {
      headers: readHeaders,
    });
    expect(targetsRes.status).toBe(200);
    const targetsJson = (await targetsRes.json()) as { enabled: boolean; targets: Array<{ targetId: string; isStandIn: boolean }> };
    expect(targetsJson.enabled).toBe(true);
    expect(targetsJson.targets.some((t) => t.targetId === 'compute:fixture-local' && t.isStandIn)).toBe(true);

    // 2) Create on compute WITHOUT single-use confirmation token fails closed (403)
    const unapprovedRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/create', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        values: { prompt: 'Unapproved compute render' },
        compute: { targetId: 'compute:fixture-local', driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 1.0 },
      }),
    });
    expect(unapprovedRes.status).toBe(403);

    // 3) Preview with forbidden SSH mount fails closed (403)
    const sshPreviewRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        driverId: 'fixture-local',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
        mountAllowlist: ['~/.ssh'],
      }),
    });
    expect(sshPreviewRes.status).toBe(403);

    // 4) Valid preview issues single-use bound approval token
    const previewRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        driverId: 'fixture-local',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
      }),
    });
    expect(previewRes.status).toBe(200);
    const { preview } = (await previewRes.json()) as {
      preview: { approvalProposalToken: string; ambientCredentialsMounted: number; spec: Record<string, unknown> };
    };
    expect(preview.approvalProposalToken).toMatch(/^prop_/);
    expect(preview.ambientCredentialsMounted).toBe(0);
    expect(preview.spec).toEqual({ consumer: 'creative-studio', recipeId: recipe.id });

    // 5) Tampering budgetCapUsd with that token fails closed (403)
    const tamperedRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/create', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        values: { prompt: 'Tampered budget render' },
        compute: {
          targetId: 'compute:fixture-local',
          driverId: 'fixture-local',
          ttlSeconds: 300,
          budgetCapUsd: 5.0,
          approvalProposalToken: preview.approvalProposalToken,
        },
      }),
    });
    expect(tamperedRes.status).toBe(403);

    // 6) Exact parameters + single-use token succeeds, pulls verified artifacts, and cleans up
    const createRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/create', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        values: { prompt: 'Sunset skyline over calm water' },
        compute: {
          targetId: 'compute:fixture-local',
          driverId: 'fixture-local',
          ttlSeconds: 300,
          budgetCapUsd: 1.0,
          approvalProposalToken: preview.approvalProposalToken,
          autoStopAfterRun: true,
        },
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      id: string;
      state: string;
      detail?: string;
      compute?: {
        allocationId: string;
        driverId: string;
        allocationState: string;
        displayState: string;
        provisionedNewAllocation: boolean;
        exitCode: number;
        summary: string;
        resultKind: string;
        computeDescriptor: {
          capabilityScope: string;
          isStandIn: boolean;
          executionMode: string;
          billingBasis: string;
        };
        verifiedOutputPath?: string;
        verifiedOutputSha256?: string;
        artifacts: Array<{ verified: boolean; sha256: string }>;
      };
    };
    expect(created.state).toBe('done');
    expect(created.detail).toContain('Practice run finished');
    expect(created.compute?.driverId).toBe('fixture-local');
    expect(created.compute?.allocationState).toBe('cleaned');
    expect(created.compute?.provisionedNewAllocation).toBe(true);
    expect(created.compute?.exitCode).toBe(0);
    expect(created.compute?.resultKind).toBe('standin_fixture');
    expect(created.compute?.computeDescriptor).toMatchObject({
      capabilityScope: 'standin_fixture',
      isStandIn: true,
      executionMode: 'standin_fixture',
      billingBasis: 'standin_fixture',
    });
    expect(created.compute?.verifiedOutputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(created.compute?.artifacts.length).toBeGreaterThan(0);
    expect(created.compute?.artifacts.every((a) => a.verified && /^[a-f0-9]{64}$/.test(a.sha256))).toBe(true);

    // Studio report reflects the completed compute item
    const reportRes = await app.request('http://127.0.0.1:4871/api/local-media/studio', { headers: readHeaders });
    expect(reportRes.status).toBe(200);
    const report = (await reportRes.json()) as { current?: { id: string; compute?: { allocationId: string } } };
    expect(report.current?.id).toBe(created.id);
    expect(report.current?.compute?.allocationId).toBe(created.compute?.allocationId);

    // 7) Replay of consumed single-use token fails closed (403)
    const replayRes = await app.request('http://127.0.0.1:4871/api/local-media/studio/create', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        recipe: recipe.id,
        values: { prompt: 'Replay attempt' },
        compute: {
          targetId: 'compute:fixture-local',
          driverId: 'fixture-local',
          ttlSeconds: 300,
          budgetCapUsd: 1.0,
          approvalProposalToken: preview.approvalProposalToken,
        },
      }),
    });
    expect(replayRes.status).toBe(403);
  });

  it('executes Local AI Cockpit end-to-end through /api/local/profiles/compute/* and reports cleanup_uncertain truthfully', async () => {
    const { ctx, app } = await buildTestApp(true);
    const readHeaders = readHeadersFor(ctx);
    const postHeaders = headersFor(ctx);

    // Register an uncertain-destroy stand-in provider beside fixture-local
    await ctx.nativeHosts?.computeManager?.registerProvider(
      new FixtureComputeProvider({
        driverId: 'fixture-uncertain',
        displayName: 'Fixture Uncertain Cleanup Provider (Stand-In)',
        usdPerHour: 1.5,
        maxTtlSeconds: 3600,
        faults: { failDestroyUncertain: 'outcome' },
      }),
    );

    // 1) Local AI Cockpit run WITHOUT single-use confirmation token fails closed (403)
    const unapprovedRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/run', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-27b-q4',
        taskKind: 'benchmark',
        driverId: 'fixture-local',
        ttlSeconds: 300,
        budgetCapUsd: 1.5,
      }),
    });
    expect(unapprovedRes.status).toBe(403);

    // 2) Preview + run on fixture-local -> succeeds, records run, then explicit Stop cleans up
    const previewRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-27b-q4',
        driverId: 'fixture-local',
        ttlSeconds: 300,
        budgetCapUsd: 1.5,
      }),
    });
    expect(previewRes.status).toBe(200);
    const { preview } = (await previewRes.json()) as { preview: { approvalProposalToken: string } };

    const runRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/run', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'gemma-3-27b-q4',
        taskKind: 'benchmark',
        driverId: 'fixture-local',
        ttlSeconds: 300,
        budgetCapUsd: 1.5,
        approvalProposalToken: preview.approvalProposalToken,
      }),
    });
    expect(runRes.status).toBe(200);
    const { run } = (await runRes.json()) as {
      run: {
        allocationId: string;
        driverId: string;
        taskKind: string;
        exitCode: number;
        allocationState: string;
        summary: string;
        resultKind: string;
        computeDescriptor: {
          capabilityScope: string;
          isStandIn: boolean;
          executionMode: string;
        };
        verifiedOutputSha256?: string;
        artifacts: Array<{ verified: boolean }>;
      };
    };
    expect(run.driverId).toBe('fixture-local');
    expect(run.taskKind).toBe('benchmark');
    expect(run.exitCode).toBe(0);
    expect(run.resultKind).toBe('standin_fixture');
    expect(run.computeDescriptor).toMatchObject({
      capabilityScope: 'standin_fixture',
      isStandIn: true,
      executionMode: 'standin_fixture',
    });
    expect(run.summary).toContain('Practice run finished');
    expect(run.verifiedOutputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(run.artifacts.length).toBeGreaterThan(0);
    expect(run.artifacts.every((a) => a.verified)).toBe(true);

    // Explicit Stop through Local AI Cockpit route
    const stopRes = await app.request(
      `http://127.0.0.1:4871/api/local/profiles/compute/${encodeURIComponent(run.allocationId)}/stop`,
      { method: 'POST', headers: postHeaders, body: JSON.stringify({ reason: 'Benchmark finished' }) },
    );
    expect(stopRes.status).toBe(200);
    const stopJson = (await stopRes.json()) as { allocation: { state: string; displayState: string } };
    expect(stopJson.allocation.state).toBe('cleaned');

    // 3) Run on fixture-uncertain with autoStopAfterRun -> reports cleanup_uncertain truthfully (NEVER cleaned/destroyed)
    const uncPreviewRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/preview', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'qwen-3-14b-q4',
        driverId: 'fixture-uncertain',
        ttlSeconds: 300,
        budgetCapUsd: 2.0,
      }),
    });
    expect(uncPreviewRes.status).toBe(200);
    const { preview: uncPreview } = (await uncPreviewRes.json()) as { preview: { approvalProposalToken: string } };

    const uncRunRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/run', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        modelRef: 'qwen-3-14b-q4',
        taskKind: 'eval',
        driverId: 'fixture-uncertain',
        ttlSeconds: 300,
        budgetCapUsd: 2.0,
        approvalProposalToken: uncPreview.approvalProposalToken,
        autoStopAfterRun: true,
      }),
    });
    expect(uncRunRes.status).toBe(200);
    const { run: uncRun } = (await uncRunRes.json()) as {
      run: { allocationState: string; displayState: string };
    };
    expect(uncRun.allocationState).toBe('cleanup_uncertain');
    expect(uncRun.displayState).toBe('cleanup uncertain');

    // Targets endpoint exposes recorded runs including truthful cleanup_uncertain state
    const afterTargetsRes = await app.request('http://127.0.0.1:4871/api/local/profiles/compute/targets', {
      headers: readHeaders,
    });
    expect(afterTargetsRes.status).toBe(200);
    const afterTargets = (await afterTargetsRes.json()) as {
      runs: Array<{ modelRef: string; allocationState: string }>;
    };
    expect(afterTargets.runs.some((r) => r.modelRef === 'qwen-3-14b-q4' && r.allocationState === 'cleanup_uncertain')).toBe(true);
  });
});
