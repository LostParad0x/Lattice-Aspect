import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { builtinTheme, compileTheme } from '@shared/themes';
import type { NativeWorkspaceOverviewSnapshot } from '@shared/native-architecture-contracts';
import type { SwarmStateResponse } from '../../api';
import { FRAME_PLACES, SWARM_PLACE, whereChannelOn } from '../../workspaces/NavRail';
import { buildInitialHostStatus, NativeRuntimeView, type NativeRuntimeActions, type NativeRuntimeTab } from '../NativeRuntimeSection';
import { hostsApi } from '../hosts/hosts-api';
import { computeApi } from '../compute/compute-api';
import { ColdParkController, DEFAULT_COLD_PARK_IDLE_MS, resolveTerminalColdParkEnabled } from '../terminalColdPark';

const PANELS_DIR = path.resolve(__dirname, '..');
const NOOP = () => undefined;

function richOverview(): NativeWorkspaceOverviewSnapshot {
  return {
    capturedAt: '2026-12-04T08:00:00.000Z',
    channel: 'v2',
    authoritativeStore: 'legacy-json',
    tracks: [
      {
        id: 'A1-process',
        label: 'Process Supervisor',
        wp: 'WP-3',
        state: 'live-in-v2',
        summary: 'Windows Job Object process tree custody active.',
        detail: 'Deterministic tree cleanup verified on v2 channel.',
        survivalNote: 'Bound to v2 service lifetime.',
      },
      {
        id: 'A1-terminal',
        label: 'Terminal Host',
        wp: 'WP-3',
        state: 'live-behind-switch',
        switchName: 'LATTICE_NATIVE_TERMINAL_HOST',
        summary: 'Out-of-process ConPTY host ready behind switch.',
        survivalNote: 'Survives web-service restarts when hosted.',
      },
      {
        id: 'A2-provider-v3',
        label: 'Provider V3 Layer',
        wp: 'WP-3',
        state: 'built-not-live',
        switchName: 'LATTICE_PROVIDER_V3',
        summary: 'Contract-aligned provider layer built; awaiting opt-in.',
      },
      {
        id: 'B-rooms-shadow',
        label: 'Rooms SQLite Shadow',
        wp: 'WP-3',
        state: 'fallback',
        switchName: 'LATTICE_NATIVE_ROOMS_SHADOW',
        summary: 'Shadow mirror fell back to legacy JSON authority.',
        detail: 'Authoritative legacy JSON store unaffected.',
      },
      {
        id: 'E-headless-host',
        label: 'Headless Execution Host',
        wp: 'WP-6',
        state: 'error',
        switchName: 'LATTICE_NATIVE_HEADLESS_HOST',
        summary: 'Loopback handshake probe returned an error.',
        detail: 'Inspect host pairing token expiry.',
      },
      {
        id: 'F-compute',
        label: 'Ephemeral Compute',
        wp: 'WP-7',
        state: 'off',
        switchName: 'LATTICE_NATIVE_COMPUTE',
        summary: 'Disabled by default until explicitly enabled.',
      },
      {
        id: 'G-workspace-ux',
        label: 'Native Workspace UX',
        wp: 'WP-8',
        state: 'live-in-v2',
        summary: 'Read-only swarm & native runtime overview panel.',
      },
    ],
    teammates: [
      {
        id: 'agent_alpha',
        title: 'Build Lead',
        provider: 'claude',
        projectId: 'proj_lattice',
        projectName: 'Lattice Workspace',
        execution: 'running',
        confinement: 'project-restricted',
        hue: 2,
        worktree: 'feat/native-runtime',
        viaProviderV3: true,
      },
      {
        id: 'agent_beta',
        title: 'Review Specialist',
        provider: 'codex',
        projectId: 'proj_lattice',
        projectName: 'Lattice Workspace',
        execution: 'idle',
        confinement: 'read-only',
        hue: 5,
        viaProviderV3: false,
      },
      {
        id: 'agent_removed',
        title: 'Removed Cursor Entry',
        provider: 'cursor',
        execution: 'idle',
        viaProviderV3: false,
      },
    ],
    terminals: [
      { id: 'term_01', cwdRel: 'client/src', live: true, hosted: true },
      { id: 'term_02', cwdRel: 'server', live: false, endedReason: 'service-restart', hosted: false },
    ],
    orchestration: {
      enabled: true,
      runs: 4,
      activeTasks: 3,
      blockedTasks: 1,
      pendingMail: 2,
      uncertainDispatches: 1,
      decisions: 2,
      openBlockingFindings: 1,
      items: [
        { id: 'run_01', title: 'WP-8 panel verification', status: 'running', updatedAt: '2026-12-04T07:55:00.000Z' },
      ],
      recentDecisions: [
        {
          id: 'dec_01',
          scope: 'WP-8/client',
          revisionRef: '32ef14b4',
          authority: 'owner',
          waivedCount: 1,
          decisionText: 'Proceed with read-only overview panel first.',
          createdAt: '2026-12-04T07:50:00.000Z',
        },
      ],
    },
    worktrees: {
      enabled: true,
      prepared: 3,
      claimed: 2,
      dirty: 1,
      archived: 4,
      broken: 1,
      openAnnotations: 2,
      outdatedAnnotations: 1,
      entries: [
        {
          id: 'wt_01',
          repositoryKey: 'my-workstation',
          branch: 'feat/wp8-panel',
          poolState: 'claimed',
          ownerAgentId: 'agent_alpha',
          updatedAt: '2026-12-04T07:52:00.000Z',
        },
        {
          id: 'wt_02',
          repositoryKey: 'my-workstation',
          branch: 'prep/warm-02',
          poolState: 'prepared',
          updatedAt: '2026-12-04T07:40:00.000Z',
        },
      ],
      annotations: [
        {
          id: 'ann_01',
          filePath: 'client/src/panels/NativeWorkspacePanel.tsx',
          startLine: 42,
          endLine: 48,
          revisionRef: '32ef14b4',
          status: 'open',
          bodyPreview: 'Verify tab keyboard focus order.',
        },
        {
          id: 'ann_02',
          filePath: 'client/src/panels/TerminalPanel.tsx',
          startLine: 260,
          endLine: 260,
          revisionRef: '32ef14b4',
          status: 'outdated_moved',
          bodyPreview: 'Hook shifted after header refactor.',
        },
        {
          id: 'ann_03',
          filePath: 'client/src/panels/terminalColdPark.ts',
          startLine: 18,
          endLine: 25,
          revisionRef: '32ef14b4',
          status: 'resolved',
          bodyPreview: 'Dispose cancels pending timeout cleanly.',
        },
        {
          id: 'ann_04',
          filePath: 'client/src/panels/native-workspace.css',
          startLine: 10,
          endLine: 14,
          revisionRef: '32ef14b4',
          status: 'routed_agent',
          bodyPreview: 'Check narrow container breakpoint.',
          routedTarget: 'agent_alpha',
        },
        {
          id: 'ann_05',
          filePath: 'docs/native-architecture/wp8/TRACK-G-REPORT.md',
          startLine: 1,
          endLine: 12,
          revisionRef: '32ef14b4',
          status: 'routed_issue',
          bodyPreview: 'Track follow-up integration item.',
          routedTarget: 'LA-402',
        },
      ],
    },
    hosts: {
      enabled: true,
      remoteInfraDeployed: false,
      items: [
        {
          hostId: 'host_local_01',
          keyFingerprint: 'ed25519_0123456789abcdef0123456789abcdef',
          label: 'Local Loopback Host',
          transport: 'local_pipe',
          allowedRoots: ['C:\\Projects\\sample'],
          fencingEpoch: 7,
          status: 'paired',
          pairedAt: '2026-12-04T07:00:00.000Z',
          createdAt: '2026-12-04T07:00:00.000Z',
          updatedAt: '2026-12-04T07:55:00.000Z',
        },
      ],
    },
    compute: {
      enabled: true,
      cleanupUncertainCount: 1,
      remoteInfraDeployed: false,
      providers: [
        {
          driverId: 'fixture-ephemeral',
          displayName: 'Fixture Ephemeral Runner',
          isStandIn: true,
          supportsSuspend: true,
          supportsDeterministicDestroy: true,
          supportsHeadlessColabAuth: false,
          maxTtlSeconds: 1800,
          notes: 'Deterministic local stand-in driver.',
        },
      ],
      allocations: [
        {
          id: 'alloc_01',
          projectId: 'proj_lattice',
          driverId: 'fixture-ephemeral',
          state: 'cleanup_uncertain',
          ttlSeconds: 600,
          budgetCapUsd: 1.5,
          ambientCredentialsMounted: 0,
          expiresAt: '2026-12-04T08:10:00.000Z',
          updatedAt: '2026-12-04T07:59:00.000Z',
        },
      ],
    },
  };
}

function switchesOffOverview(): NativeWorkspaceOverviewSnapshot {
  const base = richOverview();
  return {
    ...base,
    orchestration: { ...base.orchestration, enabled: false, runs: 0, items: [], recentDecisions: [] },
    worktrees: { ...base.worktrees, enabled: false, entries: [], annotations: [] },
    hosts: { enabled: false, items: [], remoteInfraDeployed: false },
    compute: { enabled: false, providers: [], allocations: [], cleanupUncertainCount: 0, remoteInfraDeployed: false },
  };
}

function richSwarmState(overrides: Partial<SwarmStateResponse> = {}): SwarmStateResponse {
  return {
    capturedAt: '2026-12-04T08:00:00.000Z',
    authoritativeStore: 'legacy-json',
    paused: false,
    orchestrationEnabled: true,
    worktreePoolEnabled: true,
    runtimeHostEnabled: true,
    issuesEnabled: true,
    projects: [{ id: 'proj_lattice', contractId: 'ctr_lattice', name: 'Lattice Workspace' }],
    agents: [
      {
        agentId: 'agent_alpha',
        managedSessionId: 'agent_alpha',
        title: 'Build Lead',
        provider: 'claude',
        projectId: 'proj_lattice',
        projectName: 'Lattice Workspace',
        execution: 'running',
        wakeMode: 'native_managed',
        pendingMailCount: 2,
      },
      {
        agentId: 'agent_beta',
        managedSessionId: 'agent_beta',
        title: 'Review Specialist',
        provider: 'codex',
        projectId: 'proj_lattice',
        projectName: 'Lattice Workspace',
        execution: 'idle',
        wakeMode: 'external_auto',
        pendingMailCount: 0,
      },
      {
        agentId: 'agent_removed',
        title: 'Removed Cursor Swarm Entry',
        provider: 'cursor',
        execution: 'idle',
        wakeMode: 'disconnected',
        pendingMailCount: 1,
      },
    ],
    runs: [
      {
        id: 'run_01',
        projectId: 'proj_lattice',
        coordinatorAgentId: 'agent_alpha',
        title: 'WP-8 panel verification',
        status: 'running',
        createdAt: '2026-12-04T07:45:00.000Z',
        updatedAt: '2026-12-04T07:55:00.000Z',
        tasks: [
          {
            id: 'task_01',
            runId: 'run_01',
            assignedAgentId: 'agent_alpha',
            title: 'Verify swarm workspace forms',
            description: 'Ensure owner-approved forms render cleanly.',
            dependsOnTaskIds: [],
            acceptanceCriteria: ['AC-1 forms render', 'AC-2 wake defaults off'],
            status: 'in_progress',
            updatedAt: '2026-12-04T07:54:00.000Z',
          },
          {
            id: 'task_02',
            runId: 'run_01',
            assignedAgentId: 'agent_beta',
            title: 'Review diff annotations',
            description: 'Check revision-bound annotations and routing.',
            dependsOnTaskIds: ['task_01'],
            acceptanceCriteria: ['AC-3 routing works'],
            status: 'pending',
            updatedAt: '2026-12-04T07:53:00.000Z',
          },
        ],
      },
      {
        id: 'run_02',
        projectId: 'proj_lattice',
        title: 'Pending follow-up sweep',
        status: 'pending',
        createdAt: '2026-12-04T07:40:00.000Z',
        updatedAt: '2026-12-04T07:40:00.000Z',
        tasks: [],
      },
    ],
    mailbox: [
      {
        id: 'mail_01',
        recipientAgentId: 'agent_alpha',
        senderKind: 'owner',
        senderId: 'agent_owner',
        runId: 'run_01',
        kind: 'peer_note',
        status: 'pending',
        summary: 'Please review the Track E swarm controls.',
        createdAt: '2026-12-04T07:56:00.000Z',
      },
      {
        id: 'mail_02',
        recipientAgentId: 'agent_beta',
        senderKind: 'agent',
        senderId: 'agent_alpha',
        kind: 'worker_done',
        status: 'acknowledged',
        summary: 'Completed initial build pass.',
        createdAt: '2026-12-04T07:50:00.000Z',
        deliveredAt: '2026-12-04T07:51:00.000Z',
      },
    ],
    reviews: [
      {
        id: 'rev_01',
        projectId: 'proj_lattice',
        taskId: 'task_01',
        reviewerAgentId: 'agent_beta',
        targetRef: 'c8f06241',
        verdict: 'changes_requested',
        updatedAt: '2026-12-04T07:57:00.000Z',
        findings: [
          {
            id: 'find_block',
            reviewId: 'rev_01',
            severity: 'blocking_defect',
            criterionRef: 'AC-1',
            summary: 'Missing approval header check',
            evidence: 'Mutation submitted without approval token.',
            fileRange: { path: 'client/src/api.ts', startLine: 170, endLine: 178 },
            status: 'open',
            updatedAt: '2026-12-04T07:57:00.000Z',
          },
          {
            id: 'find_adv',
            reviewId: 'rev_01',
            severity: 'advisory',
            criterionRef: 'AC-2',
            summary: 'Consider tightening narrow card padding',
            evidence: 'Measured 10px at 360px container width.',
            status: 'open',
            updatedAt: '2026-12-04T07:58:00.000Z',
          },
        ],
      },
    ],
    decisions: [
      {
        id: 'dec_01',
        projectId: 'proj_lattice',
        scope: 'workstream',
        revisionRef: 'c8f06241',
        authority: 'owner',
        waivedFindingIds: ['find_adv'],
        decisionText: 'Proceed with Track E interactive swarm workspace.',
        createdAt: '2026-12-04T07:58:00.000Z',
      },
    ],
    quarantinedScopes: ['runtime:proj_lattice:worker-a'],
    ...overrides,
  };
}


function noopActions(): NativeRuntimeActions {
  return { clearQuarantine: async () => undefined };
}

function renderTab(tab: NativeRuntimeTab, overrides: Partial<Parameters<typeof NativeRuntimeView>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(NativeRuntimeView, {
      overview: richOverview(),
      loading: false,
      tab,
      onTab: NOOP,
      onRefresh: NOOP,
      ...overrides,
    }),
  );
}

/**
 * The native runtime detail (2026-12-09): the rollout tracks and the hosts and compute views that the old Swarm & Native
 * Runtime panel held, now in System under Native architecture. The swarm tabs (teammates, orchestration, worktrees and
 * reviews) left with the old panel; the guided Swarm screens' own tests are in client/src/swarm/__tests__/.
 */
describe('NativeRuntimeView — tracks, hosts and compute', () => {
  it('renders header pills, a keyboard-accessible two-tab list, and all rollout states on Tracks', () => {
    const html = renderTab('tracks');
    expect(html).toContain('Native runtime');
    expect(html).not.toContain('Swarm &amp; Native Runtime');
    expect(html).toContain('Authoritative store: legacy JSON');
    expect(html).toContain('role="tablist"');
    expect((html.match(/role="tab"/g) ?? []).length).toBe(2);
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('Live here');
    expect(html).toContain('Live (behind switch)');
    expect(html).toContain('Built, not live');
    expect(html).toContain('Fallback');
    expect(html).toContain('Error');
    expect(html).toContain('Off');
    expect(html).toContain('LATTICE_NATIVE_TERMINAL_HOST');
    expect(html).toContain('Survives web-service restarts when hosted.');
    expect(html).not.toContain('Teammates');
    expect(html).not.toContain('Orchestration');
  });

  it('renders Hosts & Compute tab with Ed25519 fingerprint prefix, 0 ambient credentials, no remote infra note, and prominent sy-bad alert when cleanupUncertainCount > 0', () => {
    const html = renderTab('hosts');
    expect(html).toContain('Local Loopback Host');
    expect(html).toContain('ed25519_01234567…');
    expect(html).toContain('No remote infrastructure deployed');
    expect(html).toContain('0 ambient credentials');
    expect(html).toContain('Fixture Ephemeral Runner');
    expect(html).toContain('Stand-In Fixture');
    expect(html).toContain('nw-alert sy-bad');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Cleanup needs retry on 1 compute allocation.');
    expect(html).not.toContain('>cleanup_uncertain<');
  });

  it('renders loading, error, and honest switches-off empty states', () => {
    const loadingHtml = renderTab('tracks', { overview: undefined, loading: true });
    expect(loadingHtml).toContain('Loading the native runtime overview…');

    const errorHtml = renderTab('tracks', { overview: undefined, loading: false, error: 'HTTP 503' });
    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain('HTTP 503');

    const hostsOff = renderTab('hosts', { overview: switchesOffOverview() });
    expect(hostsOff).toContain('Remote hosts are unavailable in this beta');
    expect(hostsOff).toContain('Temporary compute is unavailable in this beta');
    expect(hostsOff).not.toContain('LATTICE_NATIVE_HEADLESS_HOST');
    expect(hostsOff).not.toContain('LATTICE_NATIVE_COMPUTE');
    expect(hostsOff).not.toContain('Cleanup needs retry on');
  });

  it('contains ZERO occurrences of the earlier product name across both tabs and every state', () => {
    const tabs: NativeRuntimeTab[] = ['tracks', 'hosts'];
    const off = switchesOffOverview();
    const swarm = richSwarmState({ paused: true, pauseReason: 'Owner paused dispatch during verification.' });
    const renders = [
      ...tabs.map((t) => renderTab(t)),
      ...tabs.map((t) => renderTab(t, { swarmState: swarm, actions: noopActions(), actionNotice: 'Saved.', actionError: 'Refused.' })),
      ...tabs.map((t) => renderTab(t, { overview: off })),
      renderTab('tracks', { overview: undefined, loading: true }),
      renderTab('tracks', { overview: undefined, loading: false, error: 'Timeout' }),
    ];
    for (const html of renders) {
      expect(html).not.toMatch(/Agentic OS/i);
    }
  });


  it('renders Quarantined runtime-host scopes card on Tracks tab only when scopes are quarantined', () => {
    const withQuarantine = renderTab('tracks', { swarmState: richSwarmState(), actions: noopActions() });
    expect(withQuarantine).toContain('Blocked after a problem');
    expect(withQuarantine).toContain('runtime:proj_lattice:worker-a');
    expect(withQuarantine).toContain('Unblock');

    const clean = renderTab('tracks', { swarmState: richSwarmState({ quarantinedScopes: [] }), actions: noopActions() });
    expect(clean).not.toContain('Blocked after a problem');
  });

  it('renders explicit not-in-this-sweep banner on Hosts & Compute tab and feedback banners / busy disabling', () => {
    const hostsHtml = renderTab('hosts', { swarmState: richSwarmState(), actions: noopActions() });
    expect(hostsHtml).toContain('role="status"');
    expect(hostsHtml).toContain('not in this sweep — no remote infrastructure deployed');

    const busyHtml = renderTab('tracks', {
      swarmState: richSwarmState(),
      actions: noopActions(),
      busy: true,
      actionNotice: 'Quarantine cleared for runtime:proj_lattice:worker-a.',
      actionError: 'Approval token rejected.',
    });
    expect(busyHtml).toContain('Quarantine cleared for runtime:proj_lattice:worker-a.');
    expect(busyHtml).toContain('Approval token rejected.');
    expect(busyHtml).toMatch(/<button type="submit" class="btn sm" disabled="">Unblock<\/button>/);
  });
});

describe('NavRail — top-level Swarm navigation place', () => {
  it('exports SWARM_PLACE, places it right after Voice in FRAME_PLACES, and preserves PLACES index order', () => {
    expect(SWARM_PLACE.id).toBe('swarm');
    expect(SWARM_PLACE.label).toBe('Swarm');
    expect(SWARM_PLACE.match('native-workspace')).toBe(true);
    expect(SWARM_PLACE.match('system')).toBe(false);

    const frameIds = FRAME_PLACES.map((p) => p.id);
    const voiceIdx = frameIds.indexOf('voice');
    expect(voiceIdx).toBeGreaterThanOrEqual(0);
    expect(frameIds[voiceIdx + 1]).toBe('swarm');
    expect(frameIds.slice(voiceIdx, frameIds.indexOf('files') + 1)).toEqual([
      'voice',
      'swarm',
      'local-models',
      'local-media',
      'files',
    ]);
    expect(frameIds.slice(0, 5)).toEqual(['workspace', 'agents', 'conversations', 'issues', 'voice']);
    expect(frameIds).toContain('files');
    expect(frameIds).toContain('knowledge');
    expect(frameIds).toContain('vault-changes');
    expect(frameIds).toContain('activity');
    expect(frameIds).toContain('shared-projects');
  });

  it('A4: gates SWARM_PLACE strictly to the v2 install channel (hidden in v1 and default channel, visible in v2)', () => {
    expect(SWARM_PLACE.channel).toBe('v2');
    expect(whereChannelOn(FRAME_PLACES, undefined).map((p) => p.id)).not.toContain('swarm');
    expect(whereChannelOn(FRAME_PLACES, 'v1').map((p) => p.id)).not.toContain('swarm');
    expect(whereChannelOn(FRAME_PLACES, 'v2').map((p) => p.id)).toContain('swarm');
    // Non-gated places remain visible in both v1 and v2.
    expect(whereChannelOn(FRAME_PLACES, 'v1').map((p) => p.id)).toContain('voice');
    expect(whereChannelOn(FRAME_PLACES, 'v1').map((p) => p.id)).toContain('agents');
  });
});

describe('NativeRuntimeSection design-system & isolation invariants', () => {
  const cssRaw = fs.readFileSync(path.join(PANELS_DIR, 'native-workspace.css'), 'utf8');
  const cssNoComments = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');

  it('native-workspace.css contains ZERO literal hex, numeric rgb, rgba, hsl, or hsla colors', () => {
    expect(cssNoComments).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(cssNoComments).not.toMatch(/\brgb\(\s*\d/i);
    expect(cssNoComments).not.toMatch(/\brgba\(/i);
    expect(cssNoComments).not.toMatch(/\bhsla?\(/i);
  });

  it('native-workspace.css defines no --th-* variables and references only valid compiled --th-* tokens', () => {
    const defined = [...cssNoComments.matchAll(/(?:^|[;{\s])(--th-[a-z0-9-]+)\s*:/g)].map((m) => m[1]);
    expect(defined).toEqual([]);

    const known = new Set(Object.keys(compileTheme(builtinTheme('signal')!.appearance).vars));
    const unknown = [...cssNoComments.matchAll(/var\(\s*(--th-[a-z0-9-]+)/g)].map((m) => m[1]!).filter((k) => !known.has(k));
    expect(unknown).toEqual([]);
  });

  it('NativeRuntimeSection.tsx never imports SystemPanel.tsx and contains ZERO raw fetch( calls', () => {
    const tsx = fs.readFileSync(path.join(PANELS_DIR, 'NativeRuntimeSection.tsx'), 'utf8');
    expect(tsx).not.toMatch(/SystemPanel/);
    expect(tsx).not.toMatch(/\bfetch\s*\(/);
  });
});

describe('ColdParkController (offscreen terminal renderer cold-parking)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stays warm while visible, detaches renderer ONLY after idle timeout while hidden, and requests repaint on resume', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T08:00:00.000Z'));

    const onPark = vi.fn();
    const onResume = vi.fn();
    const endTerminal = vi.fn();
    const ctrl = new ColdParkController({ onPark, onResume });

    expect(DEFAULT_COLD_PARK_IDLE_MS).toBe(120_000);
    expect(ctrl.parked).toBe(false);
    expect(ctrl.parkedAt).toBeUndefined();

    // Visible indefinitely: stays warm.
    vi.advanceTimersByTime(DEFAULT_COLD_PARK_IDLE_MS * 3);
    expect(onPark).not.toHaveBeenCalled();
    expect(ctrl.parked).toBe(false);

    // Hidden for less than idle timeout: still warm.
    ctrl.setVisible(false);
    vi.advanceTimersByTime(DEFAULT_COLD_PARK_IDLE_MS - 1);
    expect(onPark).not.toHaveBeenCalled();
    expect(ctrl.parked).toBe(false);

    // Crosses idle threshold: parks renderer only, never terminates session.
    vi.advanceTimersByTime(1);
    expect(onPark).toHaveBeenCalledTimes(1);
    expect(endTerminal).not.toHaveBeenCalled();
    expect(ctrl.parked).toBe(true);
    const parkedAt = ctrl.parkedAt;
    expect(typeof parkedAt).toBe('number');

    // Stays hidden longer: does not double-park.
    vi.advanceTimersByTime(60_000);
    expect(onPark).toHaveBeenCalledTimes(1);

    // Becomes visible again: resumes with repaint requested.
    ctrl.setVisible(true);
    expect(ctrl.parked).toBe(false);
    expect(ctrl.parkedAt).toBeUndefined();
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onResume).toHaveBeenCalledWith({
      needsRepaint: true,
      parkedAt,
      parkedForMs: 60_000,
    });
    expect(endTerminal).not.toHaveBeenCalled();

    ctrl.dispose();
  });

  it('cancels pending cold-park timer when shown again before timeout and honors dispose()', () => {
    vi.useFakeTimers();
    const onPark = vi.fn();
    const onResume = vi.fn();
    const ctrl = new ColdParkController({ idleMs: 5_000, onPark, onResume });

    ctrl.setVisible(false);
    vi.advanceTimersByTime(4_000);
    ctrl.setVisible(true);
    vi.advanceTimersByTime(10_000);
    expect(onPark).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();
    expect(ctrl.parked).toBe(false);

    // Hiding then disposing cancels any pending timer cleanly.
    ctrl.setVisible(false);
    ctrl.dispose();
    vi.advanceTimersByTime(10_000);
    expect(onPark).not.toHaveBeenCalled();
    expect(ctrl.parked).toBe(false);
  });

  it('supports initialVisible: false, guards NaN idleMs to default 120s, resumes on setEnabled(false), and resolves v1/v2 channel defaults', () => {
    vi.useFakeTimers();
    const onPark = vi.fn();
    const onResume = vi.fn();
    const hiddenCtrl = new ColdParkController({
      idleMs: 5_000,
      initialVisible: false,
      onPark,
      onResume,
    });
    expect(hiddenCtrl.isVisible).toBe(false);
    vi.advanceTimersByTime(4_999);
    expect(onPark).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onPark).toHaveBeenCalledTimes(1);
    expect(hiddenCtrl.parked).toBe(true);

    // Disabling cold-parking while parked resumes immediately with repaint requested.
    hiddenCtrl.setEnabled(false);
    expect(hiddenCtrl.parked).toBe(false);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onResume.mock.calls[0]?.[0]).toMatchObject({ needsRepaint: true });
    hiddenCtrl.dispose();

    // NaN idleMs MUST fall back to DEFAULT_COLD_PARK_IDLE_MS (never 0ms immediate park!).
    const nanPark = vi.fn();
    const nanCtrl = new ColdParkController({ idleMs: Number.NaN, onPark: nanPark, onResume: vi.fn() });
    nanCtrl.setVisible(false);
    vi.advanceTimersByTime(DEFAULT_COLD_PARK_IDLE_MS - 1);
    expect(nanPark).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(nanPark).toHaveBeenCalledTimes(1);
    nanCtrl.dispose();

    // Channel defaults and explicit user overrides.
    expect(resolveTerminalColdParkEnabled(undefined, 'v1')).toBe(false);
    expect(resolveTerminalColdParkEnabled(undefined, undefined)).toBe(false);
    expect(resolveTerminalColdParkEnabled(undefined, 'v2')).toBe(true);
    expect(resolveTerminalColdParkEnabled(true, 'v1')).toBe(true);
    expect(resolveTerminalColdParkEnabled(false, 'v2')).toBe(false);
  });
});

describe('Native runtime truthfulness', () => {
  it('truthfully reflects hosts/compute remoteInfraDeployed telemetry instead of hardcoding "No remote infrastructure deployed"', () => {
    const base = richOverview();
    // remoteInfraDeployed is typed literal `false` in the pre-Stage-8 contract; verify runtime truthfulness if a future service reports `true`.
    const liveRemote: NativeWorkspaceOverviewSnapshot = {
      ...base,
      hosts: { ...base.hosts, enabled: true, remoteInfraDeployed: true as unknown as false },
      compute: { ...base.compute, enabled: true, remoteInfraDeployed: true as unknown as false },
    };
    const html = renderTab('hosts', { overview: liveRemote });
    expect(html).not.toContain('No remote infrastructure deployed');
    expect(html).not.toContain('not in this sweep — no remote infrastructure deployed');
    expect(html).toContain('Remote infrastructure active');
  });
});

describe('Wave 1 Hosts & Compute tab — HeadlessHostManager & ComputePicker mount', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders truthful default-OFF posture for HeadlessHostManager and ComputePicker when flags are OFF', () => {
    const html = renderTab('hosts', { overview: switchesOffOverview() });

    expect(html).toContain('Remote hosts are unavailable in this beta');
    expect(html).toContain('Temporary compute is unavailable in this beta');
    expect(html).toContain('Execution Hosts');
    expect(html).toContain('Rented computers');
    expect(html).toContain('Off (default)');
    expect(html).toContain('Running agents on another PC is off.');
    expect(html).toContain('Rented computers are off by default.');
    expect(html).toContain('This PC (Local Default)');
    expect(html).toContain('Read-only');
    expect(html).toContain('Remote pairing disabled');
    expect(html).toContain('Local ComfyUI');
    expect(html).toContain('Rented computers off');
    expect(html).toContain('Google Colab — Blocked');
    expect(html).not.toContain('WP-6');
    expect(html).not.toContain('WP-7');
    expect(html).not.toContain('Pair host');
    expect(html).not.toContain('Preview &amp; request single-use approval');
    expect(html).not.toContain('aria-label="Compute consumer"');
    expect(html).not.toContain('LATTICE_NATIVE_HEADLESS_HOST');
    expect(html).not.toContain('LATTICE_NATIVE_COMPUTE');
  });

  it('defaults paired hosts without an active verified session to Disconnected/Unknown (never false online) and renders plain human labels without internal jargon', () => {
    const base = richOverview();
    const initial = buildInitialHostStatus({
      enabled: true,
      remoteInfraDeployed: false,
      items: [
        base.hosts.items[0]!,
        {
          ...base.hosts.items[0]!,
          hostId: 'host_pending_02',
          label: 'Pending Host',
          status: 'pending',
        },
        {
          ...base.hosts.items[0]!,
          hostId: 'host_revoked_03',
          label: 'Revoked Host',
          status: 'revoked',
        },
      ],
    });
    expect(initial.hosts[0]?.connectivity).toBe('disconnected');
    expect(initial.hosts[0]?.hasActiveSession).toBe(false);
    expect(initial.hosts[1]?.connectivity).toBe('unknown');
    expect(initial.hosts[2]?.connectivity).toBe('revoked');

    const enabledHtml = renderTab('hosts');

    expect(enabledHtml).toContain('Execution Hosts');
    expect(enabledHtml).toContain('Enabled');
    expect(enabledHtml).toContain('Pair host');
    expect(enabledHtml).toContain('Execution Target Picker');
    expect(enabledHtml).toContain('Session generation 7');
    expect(enabledHtml).toContain('Allowed folders (1 root)');
    expect(enabledHtml).toContain('Disconnected');
    expect(enabledHtml).toContain('Reconnect and update');
    expect(enabledHtml).toContain('Invalidate older sessions');
    expect(enabledHtml).toContain('Revoke');
    expect(enabledHtml).not.toContain('Verified online');
    expect(enabledHtml).not.toContain('>Online<');
    expect(enabledHtml).not.toContain('Bump epoch');
    expect(enabledHtml).not.toContain('WP-6');
    expect(enabledHtml).not.toContain('WP-7');

    expect(enabledHtml).toContain('Rented computers');
    expect(enabledHtml).toContain('Compute Target Picker (Creative Studio)');
    expect(enabledHtml).toContain('Creative Studio');
    expect(enabledHtml).toContain('Local AI Cockpit');
    expect(enabledHtml).toContain('Fixture Ephemeral Runner');
    expect(enabledHtml).toContain('Stand-In Fixture');
    expect(enabledHtml).toContain('Google Colab — Blocked');
    expect(enabledHtml).toContain('Cleanup needs retry');
    expect(enabledHtml).toContain('Retry cleanup');
    expect(enabledHtml).not.toContain('>cleanup_uncertain<');
    expect(enabledHtml).not.toContain('proposal token');

    // Mixed flags: hosts ON, compute OFF -> only hosts is interactive, compute stays default-OFF.
    const mixed: NativeWorkspaceOverviewSnapshot = {
      ...base,
      compute: { enabled: false, providers: [], allocations: [], cleanupUncertainCount: 0, remoteInfraDeployed: false },
    };
    const mixedHtml = renderTab('hosts', { overview: mixed });
    expect(mixedHtml).toContain('Pair host');
    expect(mixedHtml).toContain('Temporary compute is unavailable in this beta');
    expect(mixedHtml).toContain('Rented computers are off by default.');
    expect(mixedHtml).not.toContain('Compute Target Picker (Creative Studio)');
  });

  it('handles 404/403 disabled responses in hostsApi and computeApi without throwing or crashing', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Loopback only', code: 'FORBIDDEN' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const host403 = await hostsApi.getStatus();
    expect(host403.enabled).toBe(false);
    expect(host403.disabledReason).toContain('Loopback only');

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Not mounted', code: 'MODULE_OFF' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const compute404 = await computeApi.getStatus();
    expect(compute404.enabled).toBe(false);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Forbidden', code: 'FORBIDDEN' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const compute403 = await computeApi.getStatus();
    expect(compute403.enabled).toBe(false);
  });
});
