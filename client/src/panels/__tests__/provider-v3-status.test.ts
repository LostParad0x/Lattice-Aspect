import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { NativeTrackRow } from '@shared/native-architecture-contracts';
import type { NativeHostsStatusInfo, ProviderV3StatusInfo } from '../../api';
import { describeProviderV3, OFF_PROVIDER_V3_STATUS, resolveProviderV3Status } from '../../workspaces/providerV3Status';
import { ProviderV3StatusView } from '../../workspaces/StatusBar';
import { NativeArchitectureSection, ProviderLayerRow } from '../SystemPanel';

const baseV3: ProviderV3StatusInfo = {
  enabled: true,
  active: false,
  routing: 'ready-v3-facade',
  registeredDrivers: ['claude', 'codex', 'gemini', 'grok', 'antigravity', 'opencode', 'local'],
  activeSessionCount: 0,
  unknownTurnCount: 0,
};

describe('Provider V3 in-app status indicator', () => {
  it('resolves missing providerV3 payloads to OFF while preserving undefined while loading', () => {
    expect(resolveProviderV3Status(undefined)).toBeUndefined();
    const fallback: NativeHostsStatusInfo = { enabled: false, started: false, authoritativeStore: 'legacy-json' };
    expect(resolveProviderV3Status(fallback)).toEqual(OFF_PROVIDER_V3_STATUS);
    const withV3: NativeHostsStatusInfo = { enabled: true, started: true, authoritativeStore: 'legacy-json', providerV3: baseV3 };
    expect(resolveProviderV3Status(withV3)).toBe(baseV3);
  });

  it('renders nothing while loading and shows Unavailable on read failure instead of falsely claiming off', () => {
    expect(renderToStaticMarkup(createElement(ProviderLayerRow, {}))).toBe('');
    expect(renderToStaticMarkup(createElement(ProviderV3StatusView, {}))).toBe('');

    const errMarkup = renderToStaticMarkup(createElement(ProviderLayerRow, { error: 'timeout' }));
    expect(errMarkup).toContain('Agent connections');
    expect(errMarkup).toContain('Unavailable');
    expect(errMarkup).toContain('timeout');
    expect(errMarkup).not.toContain('Legacy v1');
    expect(errMarkup).not.toMatch(/Agentic OS/i);
    expect(renderToStaticMarkup(createElement(ProviderV3StatusView, { status: undefined }))).toBe('');
  });

  it('shows Legacy v1 in System and hides StatusBar indicator when Provider V3 is off', () => {
    const row = renderToStaticMarkup(createElement(ProviderLayerRow, { status: OFF_PROVIDER_V3_STATUS }));
    expect(row).toContain('Agent connections');
    expect(row).toContain('Working (older connection)');
    expect(row).toContain('class="faint"');
    expect(row).not.toMatch(/Agentic OS/i);

    const bar = renderToStaticMarkup(createElement(ProviderV3StatusView, { status: OFF_PROVIDER_V3_STATUS, onOpen: () => undefined }));
    expect(bar).toBe('');
  });

  it('OR-15 keeps healthy standby, ready, and live details in System and the status bar clear', () => {
    for (const [routing, phase] of [
      ['standby-v3-facade', 'Standing by'],
      ['ready-v3-facade', 'Ready'],
      ['live-v3-facade', 'Working'],
    ] as const) {
      const status: ProviderV3StatusInfo = {
        ...baseV3,
        active: routing === 'live-v3-facade',
        routing,
        activeSessionCount: routing === 'live-v3-facade' ? 2 : 0,
      };
      const row = renderToStaticMarkup(createElement(ProviderLayerRow, { status }));
      expect(row).toContain(`>${phase}<`);
      expect(row).toContain('class="sy-ok"');
      expect(row).toContain('7 AI tools');
      if (routing === 'live-v3-facade') expect(row).toContain('2 in use');
      expect(row).toContain('--no-provider-v3');
      expect(row).not.toMatch(/Agentic OS/i);

      const bar = renderToStaticMarkup(createElement(ProviderV3StatusView, { status, onOpen: () => undefined }));
      expect(bar).toBe('');
    }
  });

  it('OR-15 describes unresolved replies and routing errors in plain language, with technical details in System', () => {
    const warnStatus: ProviderV3StatusInfo = { ...baseV3, routing: 'live-v3-facade', active: true, unknownTurnCount: 2 };
    const warnRow = renderToStaticMarkup(createElement(ProviderLayerRow, { status: warnStatus }));
    expect(warnRow).toContain('class="sy-warn"');
    expect(warnRow).toContain('2 replies need review');
    const warnBar = renderToStaticMarkup(createElement(ProviderV3StatusView, { status: warnStatus, onOpen: () => undefined }));
    expect(warnBar).toContain('ide-st-item hl-st warning');
    expect(warnBar).toContain('2 replies need review');
    expect(warnBar).not.toMatch(/Agentic OS|Provider V3|launch-v2|--no-provider/i);

    const errStatus: ProviderV3StatusInfo = {
      enabled: true,
      active: false,
      routing: 'error',
      registeredDrivers: [],
      activeSessionCount: 0,
      unknownTurnCount: 0,
      error: 'send ledger corrupt',
    };
    const desc = describeProviderV3(errStatus);
    expect(desc?.tone).toBe('bad');
    expect(desc?.showInStatusBar).toBe(true);
    const errRow = renderToStaticMarkup(createElement(ProviderLayerRow, { status: errStatus }));
    expect(errRow).toContain('Not working');
    expect(errRow).toContain('class="sy-bad"');
    expect(errRow).toContain('send ledger corrupt');
    expect(errRow).not.toMatch(/Agentic OS/i);

    const errBar = renderToStaticMarkup(createElement(ProviderV3StatusView, { status: errStatus, onOpen: () => undefined }));
    expect(errBar).toContain('ide-st-item hl-st failing');
    expect(errBar).toContain('<button type="button"');
    expect(errBar).toContain('>Agents unavailable<');
    expect(errBar).toContain('Open System');
    expect(errBar).not.toMatch(/Agentic OS|Provider V3|launch-v2|--no-provider|ledger corrupt/i);
  });

  it('renders NativeArchitectureSection with all 11 track rows, honest badges, survival notes, and zero legacy branding', () => {
    const tracks: NativeTrackRow[] = [
      { id: 'A1-process', label: 'Process custody (Win32 broker)', wp: 'WP-2/3', state: 'off', switchName: 'LATTICE_NATIVE_PROCESS_HOST', summary: 'Opt-in behind switch.' },
      { id: 'A1-terminal', label: 'Hosted terminals (node-pty child)', wp: 'WP-2/3', state: 'built-not-live', switchName: 'LATTICE_NATIVE_TERMINAL_HOST', summary: 'Off by default pending packaged v2 verification.', survivalNote: 'UI reload survives; host crash ends existing terminals (failed) while new terminals fall back in-process.' },
      { id: 'A1-fswatch', label: 'Isolated file watcher (FsWatch)', wp: 'WP-2/3', state: 'live-behind-switch', switchName: 'LATTICE_NATIVE_WATCHER', summary: 'Native FsWatch active.' },
      { id: 'A2-provider-v3', label: 'Provider V3 layer', wp: 'WP-3', state: 'live-in-v2', switchName: 'LATTICE_NATIVE_PROVIDER_V3', summary: 'Provider V3 ready-v3-facade (7 drivers).' },
      { id: 'A2-runtime-host', label: 'Provider runtime host & C1 policy', wp: 'WP-3', state: 'built-not-live', switchName: 'LATTICE_NATIVE_RUNTIME_HOST', summary: 'Standby only.', survivalNote: 'Does not survive service restart.' },
      { id: 'B-rooms-shadow', label: 'Transactional rooms shadow mirror', wp: 'WP-3', state: 'off', switchName: 'LATTICE_NATIVE_SHADOW_DB', summary: 'rooms.json remains sole authoritative store.' },
      { id: 'C-orchestration', label: 'Orchestration v2, mailbox & C2 ledger', wp: 'WP-4', state: 'built-not-live', switchName: 'LATTICE_NATIVE_ORCHESTRATION', summary: 'Shadow SQLite foundation.' },
      { id: 'D-worktree-pool', label: 'Worktree prep pool & revision reviews', wp: 'WP-5', state: 'fallback', switchName: 'LATTICE_NATIVE_WORKTREE_POOL', summary: 'Degraded.' },
      { id: 'E-headless-host', label: 'Headless execution host foundation', wp: 'WP-6', state: 'built-not-live', switchName: 'LATTICE_NATIVE_HEADLESS_HOST', summary: 'No remote infra deployed.' },
      { id: 'F-compute', label: 'Ephemeral compute allocation foundation', wp: 'WP-7', state: 'error', switchName: 'LATTICE_NATIVE_COMPUTE', summary: 'Degraded.', detail: 'Writer lock held.' },
      { id: 'G-workspace-ux', label: 'Swarm & Native Runtime panel + cold-park', wp: 'WP-8', state: 'live-in-v2', summary: 'Read-only native overview panel.' },
    ];
    const html = renderToStaticMarkup(createElement(NativeArchitectureSection, { tracks }));
    expect(html).toContain('Technical details');
    expect(html).not.toContain('Open Swarm');
    expect(html).toContain('Live here');
    expect(html).toContain('Live (behind switch)');
    expect(html).toContain('Built, not live');
    expect(html).toContain('Fallback');
    expect(html).toContain('Error');
    expect(html).toContain('Off');
    expect(html).toContain('existing terminals (failed)');
    expect(html).toContain('Writer lock held.');
    expect(html).toContain('LATTICE_NATIVE_TERMINAL_HOST');
    expect(html).not.toMatch(/Agentic OS/i);
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i);

    const loadingHtml = renderToStaticMarkup(createElement(NativeArchitectureSection, {}));
    expect(loadingHtml).toContain('Checking…');

    const errorHtml = renderToStaticMarkup(createElement(NativeArchitectureSection, { error: 'service down' }));
    expect(errorHtml).toContain('Technical details unavailable: service down');
    expect(errorHtml).not.toMatch(/Agentic OS/i);
  });

  it('renders visible per-session runtime-host routing (hosted, local, and fallback with sanitized detail) inside A2-runtime-host and omits it when disabled or empty', () => {
    const tracks: NativeTrackRow[] = [
      {
        id: 'A2-runtime-host',
        label: 'Provider runtime host & C1 policy',
        wp: 'WP-3',
        state: 'live-in-v2',
        switchName: 'LATTICE_NATIVE_RUNTIME_HOST',
        summary: 'Out-of-process runtime host partially live (1 hosted session, 1 pinned in-process from fallback; partial routing, 0 quarantined).',
      },
    ];
    const mixedRuntimeHost = {
      enabled: true,
      active: true,
      routing: 'partial-in-process-fallback',
      hostedTurnsStarted: 1,
      sessions: [
        {
          sessionId: 'sess-hosted-1',
          provider: 'claude',
          route: 'runtime-host' as const,
          inProcessFallback: false,
          reason: 'runtime-host' as const,
        },
        {
          sessionId: 'sess-local-2',
          provider: 'codex',
          route: 'local-driver' as const,
          inProcessFallback: false,
          reason: 'explicit-local-driver' as const,
        },
        {
          sessionId: 'sess-fallback-3',
          provider: 'codex',
          route: 'local-driver' as const,
          inProcessFallback: true,
          reason: 'runtime-host-unavailable' as const,
          detail: 'Pipe [pipe] unavailable for pid [redacted]',
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(NativeArchitectureSection, { tracks, runtimeHost: mixedRuntimeHost }),
    );
    expect(html).toContain('aria-label="Runtime host session routing"');
    expect(html).toContain('<code>sess-hosted-1</code>');
    expect(html).toContain('claude');
    expect(html).toContain('>Runtime host<');
    expect(html).toContain('Routed to out-of-process runtime host');

    expect(html).toContain('<code>sess-local-2</code>');
    expect(html).toContain('codex');
    expect(html).toContain('>In-process<');
    expect(html).toContain('Explicitly requested in-process driver');

    expect(html).toContain('<code>sess-fallback-3</code>');
    expect(html).toContain('>In-process (fallback)<');
    expect(html).toContain('Runtime host unavailable (fallback)');
    expect(html).toContain('Pipe [pipe] unavailable for pid [redacted]');
    expect(html).not.toMatch(/Agentic OS/i);
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i);

    const disabledHtml = renderToStaticMarkup(
      createElement(NativeArchitectureSection, {
        tracks,
        runtimeHost: { ...mixedRuntimeHost, enabled: false },
      }),
    );
    expect(disabledHtml).not.toContain('Runtime host session routing');
    expect(disabledHtml).not.toContain('sess-hosted-1');

    const emptyHtml = renderToStaticMarkup(
      createElement(NativeArchitectureSection, {
        tracks,
        runtimeHost: { enabled: true, active: false, routing: 'ready-out-of-process-host', sessions: [] },
      }),
    );
    expect(emptyHtml).not.toContain('Runtime host session routing');
  });

  it('renders Stage 2 D-worktree-pool prepared/claimed counts and rooms-compare comparisonsRun/diffsFound/dropped counts cleanly using existing theme classes only', () => {
    const tracks: NativeTrackRow[] = [
      {
        id: 'D-worktree-pool',
        label: 'Worktree prep pool & revision reviews',
        wp: 'WP-5',
        state: 'live-behind-switch',
        switchName: 'LATTICE_NATIVE_WORKTREE_POOL',
        summary: 'Live behind LATTICE_NATIVE_WORKTREE_POOL_USE: WorktreeService wired to WorktreePrepPool (1 prepared, 2 claimed, 0 open annotations).',
        detail: '1 repos, 1 prepared, 3 claims, 0 direct fallbacks',
      },
      {
        id: 'rooms-compare',
        label: 'Rooms async delivery compare mode',
        wp: 'WP-3',
        state: 'live-behind-switch',
        switchName: 'LATTICE_NATIVE_ROOMS_COMPARE',
        summary: 'Live behind switch: async observe-only rooms delivery comparison active (bounded queue, zero message bodies).',
        detail: 'comparisonsRun=19 · diffsFound=2 · dropped=1 · lastDiffAt=2026-12-06T12:34:56.000Z',
      },
    ];

    const html = renderToStaticMarkup(createElement(NativeArchitectureSection, { tracks }));
    expect(html).toContain('Worktree prep pool &amp; revision reviews');
    expect(html).toContain('1 prepared, 2 claimed');
    expect(html).toContain('1 repos, 1 prepared, 3 claims, 0 direct fallbacks');
    expect(html).toContain('<code>LATTICE_NATIVE_WORKTREE_POOL</code>');
    expect(html).toContain('Rooms async delivery compare mode');
    expect(html).toContain('comparisonsRun=19');
    expect(html).toContain('diffsFound=2');
    expect(html).toContain('dropped=1');
    expect(html).toContain('lastDiffAt=2026-12-06T12:34:56.000Z');
    expect(html).toContain('<code>LATTICE_NATIVE_ROOMS_COMPARE</code>');
    expect(html).toContain('class="sw-badge sy-ok"');
    expect(html).not.toMatch(/Agentic OS/i);
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i);
  });
});
