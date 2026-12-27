import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { builtinTheme, compileTheme } from '@shared/themes';
import {
  HostPairingModal,
  HostPickerView,
  HostRevokeConfirmModal,
  formatHeadlessOperationState,
  hostsApi,
  parseAllowedRootsInput,
  resetHostsApprovalCache,
  resolveHostConnectivityDisplay,
  type HeadlessHostCoordinatorStatus,
  type HeadlessHostStateEntry,
} from '../index';

const HOSTS_DIR = path.resolve(__dirname, '..');

function sampleStatus(): HeadlessHostCoordinatorStatus {
  return {
    summary: {
      enabled: true,
      active: true,
      routing: 'local-loopback-foundation',
      pairedCount: 2,
      revokedCount: 1,
      unreachableCount: 1,
      activeTokenCount: 1,
      remoteInfraDeployed: false,
    },
    hosts: [
      {
        hostId: 'host_wsl_01',
        keyFingerprint: 'aabbccddeeff00112233445566778899',
        label: 'WSL2 Build Box',
        transport: 'local_uds',
        allowedRoots: ['C:\\Dev\\Agentic-OS', 'C:\\Temp\\worktrees'],
        fencingEpoch: 3,
        status: 'paired',
        connectivity: 'online',
        hasActiveSession: true,
        pairedAt: '2026-12-07T01:00:00.000Z',
        createdAt: '2026-12-07T01:00:00.000Z',
        updatedAt: '2026-12-07T02:00:00.000Z',
      },
      {
        hostId: 'host_mac_02',
        keyFingerprint: '11223344556677889900aabbccddeeff',
        label: 'Lab Node 2',
        transport: 'ssh_tunnel',
        allowedRoots: ['/srv/workspaces/demo'],
        fencingEpoch: 2,
        status: 'paired',
        connectivity: 'unreachable',
        hasActiveSession: true,
        pairedAt: '2026-12-07T01:10:00.000Z',
        createdAt: '2026-12-07T01:10:00.000Z',
        updatedAt: '2026-12-07T02:10:00.000Z',
      },
      {
        hostId: 'host_old_03',
        keyFingerprint: '99887766554433221100ffeeddccbbaa',
        label: 'Retired Host',
        transport: 'stdio_loopback',
        allowedRoots: ['C:\\Temp\\retired'],
        fencingEpoch: 1,
        status: 'revoked',
        connectivity: 'revoked',
        hasActiveSession: false,
        revocationReason: 'Key rotated by owner',
        revokedAt: '2026-12-07T01:30:00.000Z',
        createdAt: '2026-12-07T01:00:00.000Z',
        updatedAt: '2026-12-07T01:30:00.000Z',
      },
    ],
    operations: [
      {
        operationId: 'op_uncertain_01',
        orderingScope: 'agent:alpha',
        hostId: 'host_mac_02',
        provider: 'codex',
        worktreePath: '/srv/workspaces/demo',
        cwd: '/srv/workspaces/demo',
        fencingEpoch: 2,
        mutating: true,
        state: 'uncertain_unreachable',
        lastSeq: 2,
        events: [],
        error: 'Transport lost mid-turn',
        createdAt: '2026-12-07T02:05:00.000Z',
        updatedAt: '2026-12-07T02:10:00.000Z',
      },
      {
        operationId: 'op_live_02',
        orderingScope: 'agent:beta',
        hostId: 'host_wsl_01',
        provider: 'claude',
        worktreePath: 'C:\\Dev\\Agentic-OS',
        cwd: 'C:\\Dev\\Agentic-OS',
        fencingEpoch: 3,
        mutating: false,
        state: 'running',
        lastSeq: 1,
        events: [],
        createdAt: '2026-12-07T02:12:00.000Z',
        updatedAt: '2026-12-07T02:12:00.000Z',
      },
    ],
  };
}

describe('WP-6 Host Picker UI & API client', () => {
  afterEach(() => {
    resetHostsApprovalCache();
    vi.restoreAllMocks();
  });

  it('renders a safe local-only read-only fallback with zero raw env leaks when headlessHost switch is OFF', () => {
    const html = renderToStaticMarkup(
      createElement(HostPickerView, {
        enabled: false,
        selectedTarget: 'local',
        disabledReason: 'Headless execution host switch is disabled in Lattice Aspect.',
      }),
    );

    expect(html).toContain('Off (default)');
    expect(html).toContain('This PC (Local Default)');
    expect(html).toContain('Read-only');
    expect(html).toContain('Remote pairing disabled');
    expect(html).toContain('Zero ambient credentials');
    expect(html).toContain('Coolify never used');
    expect(html).toContain('macOS: untested');
    expect(html).not.toContain('LATTICE_NATIVE_HEADLESS_HOST');
    expect(html).not.toContain('WP-6');
    expect(html).not.toContain('Pair host');
  });

  it('distinguishes Verified online, Disconnected, Unknown, Revoked, Read-only, and Stand-in states truthfully and never labels unverified hosts online', () => {
    const base = sampleStatus();
    const unverifiedPaired: HeadlessHostStateEntry = {
      ...base.hosts[0]!,
      hostId: 'host_unverified_04',
      label: 'Unverified Node',
      connectivity: 'online',
      hasActiveSession: false,
      readOnly: true,
      isStandIn: true,
    };
    const unknownHost: HeadlessHostStateEntry = {
      ...base.hosts[0]!,
      hostId: 'host_unknown_05',
      label: 'Pending Node',
      status: 'pending',
      connectivity: 'unknown',
      hasActiveSession: false,
    };

    expect(resolveHostConnectivityDisplay(base.hosts[0]!)).toMatchObject({ state: 'verified-online', label: 'Verified online', selectable: true });
    expect(resolveHostConnectivityDisplay(base.hosts[1]!)).toMatchObject({ state: 'disconnected', label: 'Disconnected', selectable: false });
    expect(resolveHostConnectivityDisplay(base.hosts[2]!)).toMatchObject({ state: 'revoked', label: 'Revoked', selectable: false });
    expect(resolveHostConnectivityDisplay(unverifiedPaired)).toMatchObject({ state: 'unknown', label: 'Unknown', selectable: false });
    expect(resolveHostConnectivityDisplay(unknownHost)).toMatchObject({ state: 'unknown', label: 'Unknown', selectable: false });

    const status: HeadlessHostCoordinatorStatus = {
      ...base,
      hosts: [...base.hosts, unverifiedPaired, unknownHost],
    };
    const html = renderToStaticMarkup(
      createElement(HostPickerView, {
        enabled: true,
        status,
        selectedTarget: 'host:host_wsl_01',
        capabilitiesByHost: {
          host_mac_02: {
            protocolVersion: 1,
            platform: 'darwin',
            providers: ['codex'],
            supportsWorktrees: true,
            supportsJobCustody: true,
            allowedRoots: ['/srv/workspaces/demo'],
          },
        },
        onOpenPair: () => undefined,
        onRequestRevoke: () => undefined,
        onDisconnect: () => undefined,
        onReconnect: () => undefined,
        onBumpEpoch: () => undefined,
        onStopOperation: () => undefined,
      }),
    );

    expect(html).toContain('WSL2 Build Box');
    expect(html).toContain('Verified online');
    expect(html).toContain('Session generation 3');
    expect(html).toContain('Verified session active');
    expect(html).toContain('Allowed folders (2 roots)');
    expect(html).toContain('C:\\Dev\\Agentic-OS');
    expect(html).toContain('Disconnected');
    expect(html).toContain('Unknown');
    expect(html).toContain('Revoked');
    expect(html).toContain('Read-only');
    expect(html).toContain('Stand-in');
    expect(html).toContain('Local Unix socket');
    expect(html).toContain('SSH tunnel');
    expect(html).toContain('macOS (untested)');
    expect(html).toContain('Reconnect and update');
    expect(html).toContain('Invalidate older sessions');
    expect(html).toContain('Retired Host');
    expect(html).toContain('Key rotated by owner');
    expect(html).toContain('role="alert"');
    expect(html).toContain('uncertain status (host disconnected)');
    expect(html).toContain('Status uncertain (host disconnected)');
    expect(html).toContain('op_live_02');
    expect(html).toContain('Stop');
    expect(html).not.toContain('WP-6');
    expect(html).not.toContain('Bump epoch');
    expect(html).not.toContain('>local_uds<');
    expect(html).not.toContain('>ssh_tunnel<');
    expect(formatHeadlessOperationState('uncertain_unreachable')).toBe('Status uncertain (host disconnected)');
    expect(formatHeadlessOperationState('termination_uncertain')).toBe('Termination needs check');
    expect(formatHeadlessOperationState('starting')).toBe('Starting');
    expect(formatHeadlessOperationState('submitting')).toBe('Submitting');
  });

  it('surfaces termination_uncertain, starting, submitting states truthfully (never All up to date) and keeps header disconnected count aligned with banner', () => {
    const base = sampleStatus();
    const statusWithTermUncertain: HeadlessHostCoordinatorStatus = {
      ...base,
      summary: {
        ...base.summary,
        pairedCount: 1,
        unreachableCount: 0,
        revokedCount: 0,
        activeTokenCount: 0,
      },
      hosts: [
        {
          ...base.hosts[0]!,
          hostId: 'host_disconnected_only',
          label: 'Disconnected Box',
          connectivity: 'disconnected',
          hasActiveSession: false,
        },
      ],
      operations: [
        {
          ...base.operations[0]!,
          operationId: 'op_term_uncertain',
          state: 'termination_uncertain',
          error: 'Remote process exit could not be verified',
        },
        {
          ...base.operations[1]!,
          operationId: 'op_starting_01',
          state: 'starting',
        },
        {
          ...base.operations[1]!,
          operationId: 'op_submitting_01',
          state: 'submitting',
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(HostPickerView, {
        enabled: true,
        status: statusWithTermUncertain,
        selectedTarget: 'local',
        onStopOperation: () => undefined,
      }),
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('1 remote operation has an uncertain status (termination needs check).');
    expect(html).toContain('1 uncertain');
    expect(html).not.toContain('All up to date');
    expect(html).toContain('Termination needs check');
    expect(html).toContain('Starting');
    expect(html).toContain('Submitting');
    expect(html).not.toContain('termination_uncertain');
    // Stop button rendered for 'starting' operation
    expect(html).toContain('op_starting_01');
    expect(html).toContain('</svg> Stop</button>');
    // Header disconnected count agrees with disconnectedHosts even when summary.unreachableCount is 0
    expect(html).toContain('1 paired · 1 disconnected · 0 revoked · 0 active sessions');

    // Without uncertain ops, both the banner and header count agree on 1 disconnected host
    const noOpsHtml = renderToStaticMarkup(
      createElement(HostPickerView, {
        enabled: true,
        status: { ...statusWithTermUncertain, operations: [] },
        selectedTarget: 'local',
      }),
    );
    expect(noOpsHtml).toContain('1 paired host is currently disconnected.');
    expect(noOpsHtml).toContain('1 paired · 1 disconnected · 0 revoked · 0 active sessions');
  });

  it('renders HostPairingModal with protected pairing key delivery guidance (--pairing-key-env / --pairing-key-file) and disabled submit until explicitly confirmed', () => {
    const html = renderToStaticMarkup(
      createElement(HostPairingModal, {
        open: true,
        onClose: () => undefined,
        onSubmit: () => undefined,
      }),
    );

    expect(html).toContain('Pair execution host');
    expect(html).toContain('Protected one-time pairing key delivery');
    expect(html).toContain('--pairing-key-env');
    expect(html).toContain('--pairing-key-file');
    expect(html).toContain('owner-only permissions');
    expect(html).toContain('Never pass pairing secrets directly on the command line or copy them into shell history or logs');
    expect(html).not.toMatch(/C:\\Users\\/i);
    expect(html).toContain('Zero ambient credentials');
    expect(html).toContain('Coolify never used');
    expect(html).toContain('macOS untested');
    expect(html).toContain('Confirm &amp; pair host');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    expect(parseAllowedRootsInput('C:\\Dev\\A\nC:\\Dev\\B, C:\\Temp\\C')).toEqual([
      'C:\\Dev\\A',
      'C:\\Dev\\B',
      'C:\\Temp\\C',
    ]);
  });

  it('renders HostRevokeConfirmModal with explicit warning about uncertain operations and disabled submit', () => {
    const host: HeadlessHostStateEntry = sampleStatus().hosts[0]!;
    const html = renderToStaticMarkup(
      createElement(HostRevokeConfirmModal, {
        host,
        onClose: () => undefined,
        onConfirm: () => undefined,
      }),
    );

    expect(html).toContain('Revoke execution host');
    expect(html).toContain('WSL2 Build Box');
    expect(html).toContain('marked <strong>uncertain</strong>');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });

  it('maps 404 HEADLESS_HOST_OFF to disabled state and attaches per-boot approval token on mutating calls', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    // 1) GET /api/headless-hosts/status when OFF -> { enabled: false }
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Headless execution host switch is disabled in Lattice Aspect.', code: 'HEADLESS_HOST_OFF' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const offRes = await hostsApi.getStatus();
    expect(offRes.enabled).toBe(false);
    expect(offRes.disabledReason).toContain('disabled');

    // 2) POST /api/headless-hosts/:hostId/revoke -> fetches approval token first, then sends header
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ token: 'apr_boot_test_123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ host: sampleStatus().hosts[2], remoteNotified: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const revoked = await hostsApi.revokeHost('host_wsl_01', 'Owner rotated keys');
    expect(revoked.remoteNotified).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [, postInit] = fetchMock.mock.calls[2]!;
    expect((postInit?.headers as Record<string, string>)['x-agentic-os-approval']).toBe('apr_boot_test_123');
  });

  it('renders Check and update, Stop on uncertain operations, and optional loopback tunnel endpoint strictly for authenticated reconnect', async () => {
    const base = sampleStatus();
    const html = renderToStaticMarkup(
      createElement(HostPickerView, {
        enabled: true,
        status: base,
        selectedTarget: 'local',
        onReconnect: () => undefined,
        onVerifyOperation: () => undefined,
        onStopOperation: () => undefined,
      }),
    );

    expect(html).toContain('Check and update');
    expect(html).toContain('Tunnel address on this PC (optional)');
    expect(html).toContain('Optional tunnel address for Lab Node 2');
    // Both op_uncertain_01 and op_live_02 render Stop and Check and update controls
    expect(html.match(/Check and update<\/button>/g)?.length).toBe(2);
    expect(html.match(/<\/svg> Stop<\/button>/g)?.length).toBe(2);

    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ operation: base.operations[0] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await hostsApi.getOperation('op_uncertain_01', true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/headless-hosts/operations/op_uncertain_01?sync=1');

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ token: 'apr_boot_test_456' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ hostId: 'host_mac_02', reconciledCount: 1, stillUncertainIds: [], mode: 'recovery_only', executionRestored: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const recon = await hostsApi.reconnectHost('host_mac_02', { endpoint: 'http://127.0.0.1:4899' });
    expect(recon.mode).toBe('recovery_only');
    expect(recon.executionRestored).toBe(false);
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/headless-hosts/host_mac_02/reconnect');
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ endpoint: 'http://127.0.0.1:4899' });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ stopped: true, identityVerified: true, reason: 'killed_verified', operation: base.operations[0] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await hostsApi.stopOperation('op_uncertain_01', 'Owner stop');
    expect(fetchMock.mock.calls[3]?.[0]).toBe('/api/headless-hosts/operations/op_uncertain_01/stop');
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({
      reason: 'Owner stop',
    });
  });

  it('enforces Rule 7 theme tokenization on hosts.css (zero literal colors, zero --th-* defs, zero !important)', () => {
    const cssRaw = fs.readFileSync(path.join(HOSTS_DIR, 'hosts.css'), 'utf8');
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
});
