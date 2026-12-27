import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { builtinTheme, compileTheme } from '@shared/themes';
import type { ComputeLeasePreview, ComputeUsageMeteringSnapshot } from '@shared/native-architecture-contracts';
import {
  ComputeAllocationList,
  ComputeApprovalModal,
  ComputePickerView,
  CreativeStudioComputeBar,
  computeApi,
  formatComputeAllocationState,
  formatComputeDriverKind,
  formatDurationSeconds,
  formatUsd,
  resetComputeApprovalCache,
  type ComputeAllocationListItem,
} from '../index';
import { formatLocalAiComputeRunOutcome } from '../LocalAiComputeSection';

const COMPUTE_DIR = path.resolve(__dirname, '..');

function samplePreview(overrides: Partial<ComputeLeasePreview> = {}): ComputeLeasePreview {
  return {
    driverId: 'fixture-local',
    displayName: 'Fixture Compute Provider (Stand-In)',
    isStandIn: true,
    ttlSeconds: 300,
    maxDurationMs: 300_000,
    budgetCapUsd: 1.5,
    estimatedUsdPerHour: 1.2,
    estimatedTotalUsd: 0.1,
    available: true,
    ambientCredentialsMounted: 0,
    mountAllowlist: ['C:\\Temp\\safe-workspace'],
    spec: { consumer: 'creative-studio', recipeId: 'z-image-turbo' },
    approvalGatingModel: 'owner_page_single_use_ui_approval',
    ownerPageApprovalRequired: true,
    approvalProposalToken: 'prop_0123456789abcdef0123456789abcdef',
    approvalProposalExpiresAt: '2026-12-07T02:05:00.000Z',
    ...overrides,
  };
}

function sampleAllocations(): ComputeAllocationListItem[] {
  return [
    {
      id: 'alloc_active_01',
      driverId: 'fixture-local',
      state: 'running',
      displayState: 'running',
      ttlSeconds: 600,
      budgetCapUsd: 2.0,
      ambientCredentialsMounted: 0,
      expiresAt: '2026-12-07T02:10:00.000Z',
      updatedAt: '2026-12-07T02:01:00.000Z',
    },
    {
      id: 'alloc_uncertain_02',
      driverId: 'fixture-local',
      state: 'cleanup_uncertain',
      displayState: 'cleanup uncertain',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
      ambientCredentialsMounted: 0,
      expiresAt: '2026-12-07T02:00:00.000Z',
      updatedAt: '2026-12-07T02:00:30.000Z',
    },
  ];
}

describe('WP-7 Ephemeral Compute Picker UI & API client', () => {
  afterEach(() => {
    resetComputeApprovalCache();
    vi.restoreAllMocks();
  });

  it('renders a safe read-only local-only fallback and Google Colab — Blocked badge with zero raw env leaks when compute switch is OFF', () => {
    const html = renderToStaticMarkup(
      createElement(ComputePickerView, {
        enabled: false,
        consumer: 'creative-studio',
        selectedTargetId: 'local',
        options: [],
        allocations: [],
      }),
    );

    expect(html).toContain('Rented computers');
    expect(html).toContain('Off (default)');
    expect(html).toContain('Local ComfyUI');
    expect(html).toContain('Read-only');
    expect(html).toContain('Rented computers off');
    expect(html).toContain('Google Colab — Blocked');
    expect(html).toContain('No approved way yet');
    expect(html).not.toContain('WP-7');
    expect(html).not.toContain('LATTICE_NATIVE_COMPUTE');
    expect(html).not.toContain('Preview and ask for approval');
  });

  it('renders target picker with truthful driver kinds (Stand-In Fixture, Local Docker, GCP Compute Engine, Google Colab — Blocked) and lease preview form when enabled', () => {
    expect(formatComputeDriverKind({ kind: 'ephemeral-compute', driverId: 'fixture-local', isStandIn: true }).label).toBe('Stand-In Fixture');
    expect(formatComputeDriverKind({ kind: 'ephemeral-compute', driverId: 'local-docker', isStandIn: false }).label).toBe('Local Docker (Configured, Inert)');
    expect(formatComputeDriverKind({ kind: 'ephemeral-compute', driverId: 'gcp-compute-engine', isStandIn: false }).label).toBe('GCP Compute Engine (Configured, Inert)');
    expect(formatComputeDriverKind({ kind: 'ephemeral-compute', driverId: 'google-colab', isStandIn: false }).label).toBe('Google Colab — Blocked');

    const html = renderToStaticMarkup(
      createElement(ComputePickerView, {
        enabled: true,
        consumer: 'local-ai-cockpit',
        selectedTargetId: 'compute:fixture-local',
        options: [
          { targetId: 'local', kind: 'local', displayName: 'Local AI Server', isStandIn: false, available: true },
          {
            targetId: 'compute:fixture-local',
            kind: 'ephemeral-compute',
            driverId: 'fixture-local',
            displayName: 'Fixture Compute Provider (Stand-In)',
            isStandIn: true,
            available: true,
            maxTtlSeconds: 7200,
            estimatedUsdPerHour: 1.2,
          },
          {
            targetId: 'compute:local-docker',
            kind: 'ephemeral-compute',
            driverId: 'local-docker',
            displayName: 'Local Docker Runner',
            isStandIn: false,
            available: false,
          },
          {
            targetId: 'compute:gcp-compute-engine',
            kind: 'ephemeral-compute',
            driverId: 'gcp-compute-engine',
            displayName: 'GCP Compute Runner',
            isStandIn: false,
            available: false,
          },
        ],
        allocations: [],
        onRequestPreview: () => undefined,
      }),
    );

    expect(html).toContain('Enabled');
    expect(html).toContain('Compute Target Picker (Local AI Cockpit)');
    expect(html).toContain('Fixture Compute Provider (Stand-In)');
    expect(html).toContain('Stand-In Fixture');
    expect(html).toContain('Local Docker (Configured, Inert)');
    expect(html).toContain('GCP Compute Engine (Configured, Inert)');
    expect(html).toContain('$1.20/hr');
    expect(html).toContain('Preview and ask for approval');
    expect(html).toContain('Google Colab — Blocked');
    expect(html).not.toContain('WP-7');
    expect(html).not.toContain('(local-ai-cockpit)');
  });

  it('renders ComputeApprovalModal with plain human copy (Approval code, no raw proposal token), exact workload, zero ambient credentials, time limit, budget cap, and disabled submit until confirmed', () => {
    const html = renderToStaticMarkup(
      createElement(ComputeApprovalModal, {
        preview: samplePreview(),
        nowMs: Date.parse('2026-12-07T02:00:00.000Z'),
        onCancel: () => undefined,
        onConfirm: () => undefined,
      }),
    );

    expect(html).toContain('Single-use compute approval');
    expect(html).toContain('0 ambient credentials mounted.');
    expect(html).toContain('~/.ssh');
    expect(html).toContain('Secret Store are strictly excluded');
    expect(html).toContain('Consumer: Creative Studio');
    expect(html).toContain('Recipe: z-image-turbo');
    expect(html).toContain('C:\\Temp\\safe-workspace');
    expect(html).toContain('5m 0s');
    expect(html).toContain('$1.50');
    expect(html).toContain('Approval code');
    expect(html).toContain('prop_0123456789abc');
    expect(html).toContain('Stand-In Fixture');
    expect(html).not.toMatch(/proposal token/i);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });

  it('renders ComputeAllocationList with live spend meter, time limit countdown, Stop button, and plain human Cleanup needs retry alert without raw cleanup_uncertain text', () => {
    const metering: Record<string, ComputeUsageMeteringSnapshot> = {
      alloc_active_01: {
        allocationId: 'alloc_active_01',
        state: 'running',
        displayState: 'running',
        budgetCapUsd: 2.0,
        accruedUsd: 0.8,
        remainingUsd: 1.2,
        utilizationRatio: 0.4,
        elapsedSeconds: 120,
        remainingTtlSeconds: 480,
        estimatedUsdPerHour: 1.2,
        budgetExceeded: false,
        timeLimitExceeded: false,
        meteredAt: '2026-12-07T02:02:00.000Z',
      },
    };
    const html = renderToStaticMarkup(
      createElement(ComputeAllocationList, {
        allocations: sampleAllocations(),
        meteringById: metering,
        nowMs: Date.parse('2026-12-07T02:02:00.000Z'),
        onStop: () => undefined,
        onRetryCleanup: () => undefined,
      }),
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('Cleanup needs retry');
    expect(html).toContain('data-allocation-state="cleanup_uncertain"');
    expect(html).not.toContain('>cleanup_uncertain<');
    expect(html).not.toContain('in cleanup_uncertain state');
    expect(html).toContain('Retry cleanup');
    expect(html).toContain('Stop &amp; destroy');
    expect(html).toContain('$0.80');
    expect(html).toContain('$2.00');
    expect(html).toContain('8m 0s left');
    expect(html).toContain('role="progressbar"');
    expect(formatComputeAllocationState('cleanup_uncertain')).toBe('Cleanup needs retry');
    expect(formatDurationSeconds(3661)).toBe('1h 1m 1s');
    expect(formatUsd(0.0025)).toBe('$0.0025');
  });

  it('maps 404 COMPUTE_OFF cleanly and sends x-agentic-os-approval + approvalProposalToken on provisionAllocation', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    // 1) GET /api/compute/status when OFF
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Ephemeral compute is switched off', code: 'COMPUTE_OFF' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const status = await computeApi.getStatus();
    expect(status.enabled).toBe(false);

    // 2) POST /api/compute/allocations with approval token + proposal token
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ token: 'apr_compute_boot_456' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ allocation: { ...sampleAllocations()[0], createdAt: '2026-12-07T02:00:00.000Z' }, metering: {} }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await computeApi.provisionAllocation({
      driverId: 'fixture-local',
      ttlSeconds: 300,
      maxDurationMs: 300_000,
      budgetCapUsd: 1.0,
      approvalProposalToken: 'prop_single_use_789',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [, postInit] = fetchMock.mock.calls[2]!;
    expect((postInit?.headers as Record<string, string>)['x-agentic-os-approval']).toBe('apr_compute_boot_456');
    expect(JSON.parse(String(postInit?.body))).toMatchObject({
      driverId: 'fixture-local',
      approvalProposalToken: 'prop_single_use_789',
    });
  });

  it('enforces Rule 7 theme tokenization on compute.css (zero literal colors, zero --th-* defs, zero !important)', () => {
    const cssRaw = fs.readFileSync(path.join(COMPUTE_DIR, 'compute.css'), 'utf8');
    const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');

    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(\s*\d/i);
    expect(css).not.toMatch(/\bhsla?\s*\(\s*\d/i);
    expect(css).not.toMatch(/!important/i);
    expect(css).not.toMatch(/(?:^|[;{\s])--th-[a-z0-9-]+\s*:/);

    const knownTokens = new Set(Object.keys(compileTheme(builtinTheme('signal')!.appearance).vars));
    for (const match of css.matchAll(/var\(\s*(--th-[a-z0-9-]+)/g)) {
      expect(knownTokens.has(match[1]!)).toBe(true);
    }
  });

  it('renders truthful validation-workload vs stand-in labels in CreativeStudioComputeBar and LocalAiComputeSection helpers', () => {
    const dockerBarHtml = renderToStaticMarkup(
      createElement(CreativeStudioComputeBar, {
        enabled: true,
        targets: [
          { targetId: 'local', kind: 'local', displayName: 'Local ComfyUI', isStandIn: false, available: true },
          { targetId: 'compute:docker-local', kind: 'ephemeral-compute', driverId: 'docker-local', displayName: 'Local Docker Engine', isStandIn: false, available: true },
        ],
        selectedTargetId: 'compute:docker-local',
        onSelectTarget: () => undefined,
        ttlSeconds: 300,
        onTtlSeconds: () => undefined,
        budgetCapUsd: 1,
        onBudgetCapUsd: () => undefined,
        onCancelApproval: () => undefined,
        onConfirmApproval: () => undefined,
      }),
    );
    expect(dockerBarHtml).toContain('Small test job only. It doesn’t make images or video.');

    const fixtureBarHtml = renderToStaticMarkup(
      createElement(CreativeStudioComputeBar, {
        enabled: true,
        targets: [
          { targetId: 'local', kind: 'local', displayName: 'Local ComfyUI', isStandIn: false, available: true },
          { targetId: 'compute:fixture-local', kind: 'ephemeral-compute', driverId: 'fixture-local', displayName: 'Fixture Compute Provider (Stand-In)', isStandIn: true, available: true },
        ],
        selectedTargetId: 'compute:fixture-local',
        onSelectTarget: () => undefined,
        ttlSeconds: 300,
        onTtlSeconds: () => undefined,
        budgetCapUsd: 1,
        onBudgetCapUsd: () => undefined,
        onCancelApproval: () => undefined,
        onConfirmApproval: () => undefined,
      }),
    );
    expect(fixtureBarHtml).toContain('Practice run (made-up output)');

    expect(formatLocalAiComputeRunOutcome({ resultKind: 'validation_workload', taskKind: 'benchmark' })).toBe(
      'Validation workload completed (verified report — not GPU model inference)',
    );
    expect(formatLocalAiComputeRunOutcome({ resultKind: 'standin_fixture', taskKind: 'eval' })).toBe(
      'Practice run finished',
    );
  });
});
