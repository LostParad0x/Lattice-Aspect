import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { AlertTriangle, CheckCircle2, Cpu, Info, Layers, RefreshCw, Server, ShieldAlert } from 'lucide-react';
import type { ComputeAllocationState, ComputeAllocationSummaryItem, ComputeConsumerKind, ComputePickerOption, HeadlessHostPairingStatus, NativeTrackRolloutState, NativeTrackRow, NativeWorkspaceOverviewSnapshot } from '@shared/native-architecture-contracts';
import { api, type SwarmStateResponse } from '../api';
import { fmtDate, relTime } from '../components/ui';
import { EphemeralComputeManager } from './compute/ComputePicker';
import { formatComputeAllocationState, formatComputeDriverKind, type ComputeAllocationListItem } from './compute/types';
import { HeadlessHostManager } from './hosts/HostPicker';
import { formatHeadlessTransport, type HeadlessHostCoordinatorStatus } from './hosts/types';
import './native-workspace.css';

/**
 * Native runtime (WP-8, Track E; moved out of the Swarm place on 2026-12-09 when Swarm became its own guided screens):
 * the rollout matrix of Lattice Aspect's native architecture tracks (A1-G), the runtime host's quarantined scopes, and
 * the headless hosts and ephemeral compute. It lives in the System panel's Native architecture section.
 *
 * Opening it, switching between its two views or refreshing never starts, sends, grants or retargets anything. Clearing a
 * quarantined scope asks for the owner's reason and carries the service's approval token (client/src/api.ts). It reads
 * GET /api/native-hosts/overview and GET /api/native-hosts/swarm/state every 15 s only while it is shown.
 */

export type NativeRuntimeTab = 'tracks' | 'hosts';

export interface NativeRuntimeActions {
  clearQuarantine: (input: { scope: string; reason: string }) => Promise<boolean | void>;
}

export interface NativeRuntimeViewProps {
  overview?: NativeWorkspaceOverviewSnapshot;
  swarmState?: SwarmStateResponse;
  loading: boolean;
  error?: string;
  busy?: boolean;
  actionNotice?: string;
  actionError?: string;
  tab: NativeRuntimeTab;
  onTab: (tab: NativeRuntimeTab) => void;
  onRefresh: () => void;
  actions?: NativeRuntimeActions;
  visible?: boolean;
}

type Tone = 'ok' | 'accent' | 'info' | 'warn' | 'bad' | 'off';
type NativeWorkspaceActions = NativeRuntimeActions;

const OVERVIEW_POLL_MS = 15_000;

const TABS: ReadonlyArray<{ id: NativeRuntimeTab; label: string }> = [
  { id: 'tracks', label: 'Tracks' },
  { id: 'hosts', label: 'Hosts & Compute' },
];

const TRACK_BADGE: Record<NativeTrackRolloutState, { label: string; tone: Tone }> = {
  'live-in-v2': { label: 'Live here', tone: 'ok' },
  'live-behind-switch': { label: 'Live (behind switch)', tone: 'accent' },
  ready: { label: 'Ready', tone: 'info' },
  'built-not-live': { label: 'Built, not live', tone: 'info' },
  fallback: { label: 'Fallback', tone: 'warn' },
  error: { label: 'Error', tone: 'bad' },
  off: { label: 'Off', tone: 'off' },
};

const HOST_OVERVIEW_STATUS: Record<HeadlessHostPairingStatus, { label: string; tone: Tone }> = {
  paired: { label: 'Disconnected', tone: 'warn' },
  pending: { label: 'Unknown', tone: 'off' },
  revoked: { label: 'Revoked', tone: 'bad' },
};

const ALLOCATION_TONE: Record<ComputeAllocationState, Tone> = {
  requested: 'info',
  awaiting_owner_auth: 'warn',
  provisioning: 'accent',
  ready: 'ok',
  running: 'ok',
  suspended: 'info',
  cleaning: 'info',
  cleaned: 'off',
  cleanup_uncertain: 'bad',
};

function fingerprintPrefix(fp: string): string {
  return fp.length > 16 ? `${fp.slice(0, 16)}…` : fp;
}

function QuarantineCard({ scopes, busy, actions }: { scopes: readonly string[]; busy: boolean; actions?: NativeWorkspaceActions }) {
  const [reasons, setReasons] = useState<Record<string, string>>({});
  if (!scopes.length) return null;
  const onClear = (e: FormEvent, scope: string) => {
    e.preventDefault();
    const reason = (reasons[scope] ?? '').trim();
    if (!reason || !actions) return;
    void actions.clearQuarantine({ scope, reason }).then(() => {
      setReasons((prev) => ({ ...prev, [scope]: '' }));
    });
  };
  return (
    <section className="nw-sec" aria-label="Blocked after a problem">
      <div className="nw-sec-head">
        <h3 className="nw-sec-title">
          <ShieldAlert size={13} aria-hidden /> Blocked after a problem
        </h3>
        <span className="nw-pill" data-tone="warn">
          {scopes.length} blocked
        </span>
      </div>
      <p className="nw-note">
        Something went wrong here, so no new work can start until you unblock it. Say why it’s safe to go on.
      </p>
      <div className="nw-stack">
        {scopes.map((scope) => (
          <form key={scope} className="nw-quarantine-row" onSubmit={(e) => onClear(e, scope)}>
            <code className="nw-code">{scope}</code>
            <input
              type="text"
              className="nw-input"
              aria-label={`Why you’re unblocking ${scope}`}
              placeholder="Why you’re unblocking this"
              value={reasons[scope] ?? ''}
              onChange={(e) => setReasons((prev) => ({ ...prev, [scope]: e.target.value }))}
              required
            />
            <button type="submit" className="btn sm" disabled={busy || !actions}>
              Unblock
            </button>
          </form>
        ))}
      </div>
    </section>
  );
}

function TracksTab({
  tracks,
  shadowDrift,
  swarmState,
  busy,
  actions,
}: {
  tracks: readonly NativeTrackRow[];
  shadowDrift?: NativeWorkspaceOverviewSnapshot['shadowDrift'];
  swarmState?: SwarmStateResponse;
  busy: boolean;
  actions?: NativeWorkspaceActions;
}) {
  const counts = {
    liveV2: tracks.filter((t) => t.state === 'live-in-v2').length,
    behindSwitch: tracks.filter((t) => t.state === 'live-behind-switch').length,
    builtNotLive: tracks.filter((t) => t.state === 'built-not-live').length,
    fallbackOrErr: tracks.filter((t) => t.state === 'fallback' || t.state === 'error').length,
  };
  return (
    <>
      <section className="nw-sec" aria-label="Native architecture rollout matrix">
        <div className="nw-sec-head">
          <h3 className="nw-sec-title">
            <Layers size={13} aria-hidden /> Rollout matrix (Tracks A1–G)
          </h3>
          <span className="nw-meta">Honest status of every native runtime track in Lattice Aspect</span>
        </div>
        {shadowDrift && shadowDrift.agentImportCompleted === false ? (
          <div className="nw-alert" role="status">
            <AlertTriangle size={13} aria-hidden />
            <span>
              Startup shadow import{' '}
              {shadowDrift.agentImportInProgress || shadowDrift.agentImportStatus === 'running'
                ? 'in progress'
                : `incomplete (${shadowDrift.agentImportStatus ?? 'idle'})`}
              {shadowDrift.agentImportProcessedSessions !== undefined && shadowDrift.agentImportTotalSessions !== undefined
                ? ` — ${shadowDrift.agentImportProcessedSessions}/${shadowDrift.agentImportTotalSessions} sessions`
                : ''}
            </span>
          </div>
        ) : null}
        <div className="nw-kpis">
          <div className="nw-kpi" data-tone={counts.liveV2 > 0 ? 'ok' : undefined}>
            <span className="nw-kpi-label">Live here</span>
            <span className="nw-kpi-val">{counts.liveV2}</span>
          </div>
          <div className="nw-kpi" data-tone={counts.behindSwitch > 0 ? 'accent' : undefined}>
            <span className="nw-kpi-label">Behind switch</span>
            <span className="nw-kpi-val">{counts.behindSwitch}</span>
          </div>
          <div className="nw-kpi">
            <span className="nw-kpi-label">Built, not live</span>
            <span className="nw-kpi-val">{counts.builtNotLive}</span>
          </div>
          <div className="nw-kpi" data-tone={counts.fallbackOrErr > 0 ? 'warn' : undefined}>
            <span className="nw-kpi-label">Fallback / Error</span>
            <span className="nw-kpi-val">{counts.fallbackOrErr}</span>
          </div>
        </div>
        {tracks.length ? (
          <div className="nw-table-wrap ui-table-scroll">
            <table className="ui-table nw-table">
              <thead>
                <tr>
                  <th>Track</th>
                  <th>WP</th>
                  <th>State</th>
                  <th>Switch</th>
                  <th>Summary &amp; survival</th>
                </tr>
              </thead>
              <tbody>
                {tracks.map((row) => {
                  const badge = TRACK_BADGE[row.state];
                  return (
                    <tr key={row.id}>
                      <td>
                        <div className="nw-track-name">{row.label}</div>
                        <div className="nw-track-sub">{row.id}</div>
                      </td>
                      <td>
                        <span className="nw-pill">{row.wp}</span>
                      </td>
                      <td>
                        <span className="nw-pill" data-tone={badge.tone} data-track-state={row.state}>
                          {badge.label}
                        </span>
                      </td>
                      <td>{row.switchName ? <code className="nw-code">{row.switchName}</code> : <span className="nw-meta">—</span>}</td>
                      <td>
                        <div>{row.summary}</div>
                        {row.detail ? <p className="nw-track-detail">{row.detail}</p> : null}
                        {row.survivalNote ? <p className="nw-track-survival">{row.survivalNote}</p> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="nw-empty">
            <p className="nw-empty-title">No track rows reported</p>
            <p className="nw-empty-note">Lattice Aspect returned an empty rollout matrix for this runtime snapshot.</p>
          </div>
        )}
      </section>

      {swarmState?.quarantinedScopes.length ? <QuarantineCard scopes={swarmState.quarantinedScopes} busy={busy} actions={actions} /> : null}
    </>
  );
}


function AllocationRow({ item }: { item: ComputeAllocationSummaryItem }) {
  const tone = ALLOCATION_TONE[item.state] ?? 'info';
  return (
    <tr>
      <td>
        <code className="nw-code">{item.id}</code>
      </td>
      <td>
        <code className="nw-code">{item.driverId}</code>
      </td>
      <td>
        <span className={`nw-pill${item.state === 'cleanup_uncertain' ? ' sy-bad' : ''}`} data-tone={tone} data-allocation-state={item.state}>
          {formatComputeAllocationState(item.state)}
        </span>
      </td>
      <td className="num">{item.ttlSeconds}s</td>
      <td className="num">${item.budgetCapUsd.toFixed(2)}</td>
      <td>
        <span className="nw-pill" data-tone="ok">
          {item.ambientCredentialsMounted} ambient credentials
        </span>
      </td>
    </tr>
  );
}

export function buildInitialHostStatus(hosts: NativeWorkspaceOverviewSnapshot['hosts']): HeadlessHostCoordinatorStatus {
  const pairedCount = hosts.items.filter((h) => h.status === 'paired').length;
  const revokedCount = hosts.items.filter((h) => h.status === 'revoked').length;
  return {
    summary: {
      enabled: hosts.enabled,
      active: hosts.enabled,
      routing: hosts.enabled ? 'local-loopback-foundation' : 'off',
      pairedCount,
      revokedCount,
      unreachableCount: 0,
      activeTokenCount: 0,
      remoteInfraDeployed: hosts.remoteInfraDeployed,
    },
    hosts: hosts.items.map((item) => ({
      ...item,
      connectivity: item.status === 'revoked' ? 'revoked' : item.status === 'paired' ? 'disconnected' : 'unknown',
      hasActiveSession: false,
    })),
    operations: [],
  };
}

function buildInitialComputeOptions(
  compute: NativeWorkspaceOverviewSnapshot['compute'],
  consumer: ComputeConsumerKind,
): readonly ComputePickerOption[] {
  const localOption: ComputePickerOption = {
    targetId: 'local',
    kind: 'local',
    displayName: consumer === 'creative-studio' ? 'Local ComfyUI' : 'Local AI Server',
    isStandIn: false,
    available: true,
  };
  return [
    localOption,
    ...compute.providers.map((prov): ComputePickerOption => ({
      targetId: `compute:${prov.driverId}`,
      kind: 'ephemeral-compute',
      driverId: prov.driverId,
      displayName: prov.displayName,
      isStandIn: prov.isStandIn,
      available: true,
      maxTtlSeconds: prov.maxTtlSeconds,
      ...(prov.notes ? { reason: prov.notes } : {}),
    })),
  ];
}

function buildInitialComputeAllocations(
  compute: NativeWorkspaceOverviewSnapshot['compute'],
): readonly ComputeAllocationListItem[] {
  return compute.allocations.map((alloc) => ({
    ...alloc,
    displayState: formatComputeAllocationState(alloc.state),
  }));
}

function HostsComputeTab({ overview, visible = true }: { overview: NativeWorkspaceOverviewSnapshot; visible?: boolean }) {
  const { hosts, compute } = overview;
  const [computeConsumer, setComputeConsumer] = useState<ComputeConsumerKind>('creative-studio');
  const anyRemoteDeployed = hosts.remoteInfraDeployed || compute.remoteInfraDeployed;
  const initialHostStatus = useMemo(
    () => (hosts.enabled ? buildInitialHostStatus(hosts) : undefined),
    [hosts],
  );
  const initialComputeOptions = useMemo(
    () => (compute.enabled ? buildInitialComputeOptions(compute, computeConsumer) : []),
    [compute, computeConsumer],
  );
  const initialComputeAllocations = useMemo(
    () => (compute.enabled ? buildInitialComputeAllocations(compute) : []),
    [compute],
  );
  const hostDisabledReason = hosts.enabled
    ? undefined
    : 'Remote hosts are unavailable in this beta. All work stays on this PC.';
  const computeDisabledReason = compute.enabled
    ? undefined
    : 'Temporary compute is unavailable in this beta. Creative Studio and Local AI Cockpit use this PC.';

  return (
    <>
      <div className="nw-notice" data-tone={anyRemoteDeployed ? 'ok' : 'info'} role="status">
        <Info size={15} aria-hidden />
        <div>
          {anyRemoteDeployed ? (
            <>
              <strong>Remote infrastructure active.</strong>{' '}
              Paired remote hosts or live compute drivers are reported below; verify cleanup states before retiring leases.
            </>
          ) : (
            <>
              <strong>Remote hosts and ephemeral compute are not in this sweep — no remote infrastructure deployed.</strong>{' '}
              This tab displays read-only local telemetry and stand-in registrations only.
            </>
          )}
        </div>
      </div>

      {compute.cleanupUncertainCount > 0 ? (
        <div className="nw-alert sy-bad" role="alert">
          <AlertTriangle size={15} aria-hidden />
          <div>
            <strong>
              Cleanup needs retry on {compute.cleanupUncertainCount} compute allocation{compute.cleanupUncertainCount === 1 ? '' : 's'}.
            </strong>{' '}
            Destroy confirmation was not received from the compute provider; verify external resource state before provisioning new leases.
          </div>
        </div>
      ) : null}

      <section className="nw-sec" aria-label="Paired PCs">
        <div className="nw-sec-head">
          <h3 className="nw-sec-title">
            <Server size={13} aria-hidden /> Paired local &amp; headless hosts
          </h3>
          <span className="nw-pill" data-tone={hosts.remoteInfraDeployed ? 'ok' : 'info'}>
            {hosts.remoteInfraDeployed ? 'Remote infrastructure active' : 'No remote infrastructure deployed'}
          </span>
        </div>
        {!hosts.enabled ? (
          <div className="nw-empty">
            <p className="nw-empty-title">Remote hosts are unavailable in this beta</p>
            <p className="nw-empty-note">
              This copy runs on your PC. There is no remote host switch to turn on.
            </p>
          </div>
        ) : hosts.items.length ? (
          <div className="nw-table-wrap ui-table-scroll">
            <table className="ui-table nw-table">
              <thead>
                <tr>
                  <th>Host</th>
                  <th>Transport</th>
                  <th>Ed25519 fingerprint</th>
                  <th className="num">Session generation</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {hosts.items.map((host) => {
                  const hostBadge = HOST_OVERVIEW_STATUS[host.status];
                  return (
                    <tr key={host.hostId}>
                      <td>
                        <div className="nw-track-name">{host.label}</div>
                        <div className="nw-track-sub">{host.hostId}</div>
                      </td>
                      <td>
                        <span>{formatHeadlessTransport(host.transport)}</span>
                      </td>
                      <td>
                        <code className="nw-code" title={host.keyFingerprint}>
                          {fingerprintPrefix(host.keyFingerprint)}
                        </code>
                      </td>
                      <td className="num">{host.fencingEpoch}</td>
                      <td>
                        <span className="nw-pill" data-tone={hostBadge.tone} data-host-status={host.status}>
                          {hostBadge.label}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="nw-note">No PCs paired yet.</p>
        )}
        <HeadlessHostManager
          visible={visible}
          fetchOnMount={hosts.enabled}
          initialEnabled={hosts.enabled}
          initialDisabledReason={hostDisabledReason}
          initialStatus={initialHostStatus}
          remoteInfraDeployed={hosts.remoteInfraDeployed}
          showEnvHint={false}
        />
      </section>

      <section className="nw-sec" aria-label="Ephemeral compute providers and allocations">
        <div className="nw-sec-head">
          <h3 className="nw-sec-title">
            <Cpu size={13} aria-hidden /> Ephemeral compute
          </h3>
          <div className="nw-head-pills">
            {compute.enabled ? (
              <div className="nw-actions-row" role="group" aria-label="Compute consumer">
                <button
                  type="button"
                  className={`btn sm${computeConsumer === 'creative-studio' ? ' primary' : ' ghost'}`}
                  aria-pressed={computeConsumer === 'creative-studio'}
                  onClick={() => setComputeConsumer('creative-studio')}
                >
                  Creative Studio
                </button>
                <button
                  type="button"
                  className={`btn sm${computeConsumer === 'local-ai-cockpit' ? ' primary' : ' ghost'}`}
                  aria-pressed={computeConsumer === 'local-ai-cockpit'}
                  onClick={() => setComputeConsumer('local-ai-cockpit')}
                >
                  Local AI Cockpit
                </button>
              </div>
            ) : null}
            <span className="nw-pill" data-tone="ok">
              0 ambient credentials
            </span>
            <span className="nw-pill" data-tone={compute.remoteInfraDeployed ? 'ok' : 'info'}>
              {compute.remoteInfraDeployed ? 'Remote infrastructure active' : 'No remote infrastructure deployed'}
            </span>
          </div>
        </div>
        {!compute.enabled ? (
          <div className="nw-empty">
            <p className="nw-empty-title">Temporary compute is unavailable in this beta</p>
            <p className="nw-empty-note">
              Creative Studio and Local AI Cockpit use this PC.
            </p>
          </div>
        ) : (
          <>
            {compute.providers.length ? (
              <div className="nw-table-wrap ui-table-scroll">
                <table className="ui-table nw-table">
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Driver</th>
                      <th>Mode</th>
                      <th className="num">Max time limit</th>
                      <th>Capabilities</th>
                    </tr>
                  </thead>
                  <tbody>
                    {compute.providers.map((prov) => {
                      const driverKind = formatComputeDriverKind(prov);
                      return (
                        <tr key={prov.driverId}>
                          <td>
                            <div className="nw-track-name">{prov.displayName}</div>
                            {prov.notes ? <div className="nw-track-sub">{prov.notes}</div> : null}
                          </td>
                          <td>
                            <code className="nw-code">{prov.driverId}</code>
                          </td>
                          <td>
                            <span className="nw-pill" data-tone={driverKind.tone}>
                              {driverKind.label}
                            </span>
                          </td>
                          <td className="num">{prov.maxTtlSeconds}s</td>
                          <td>
                            <div className="nw-teammate-tags">
                              {prov.supportsDeterministicDestroy ? <span className="nw-pill" data-tone="ok">Deterministic destroy</span> : null}
                              {prov.supportsSuspend ? <span className="nw-pill">Suspend</span> : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="nw-note">No ephemeral compute providers registered.</p>
            )}

            {compute.allocations.length ? (
              <div className="nw-table-wrap ui-table-scroll">
                <table className="ui-table nw-table">
                  <thead>
                    <tr>
                      <th>Allocation</th>
                      <th>Driver</th>
                      <th>State</th>
                      <th className="num">Time limit</th>
                      <th className="num">Budget cap</th>
                      <th>Isolation</th>
                    </tr>
                  </thead>
                  <tbody>
                    {compute.allocations.map((alloc) => (
                      <AllocationRow key={alloc.id} item={alloc} />
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="nw-note">No ephemeral compute allocations active or recorded.</p>
            )}
          </>
        )}
        <EphemeralComputeManager
          visible={visible}
          consumer={computeConsumer}
          fetchOnMount={compute.enabled}
          initialEnabled={compute.enabled}
          initialDisabledReason={computeDisabledReason}
          initialOptions={initialComputeOptions}
          initialAllocations={initialComputeAllocations}
          showEnvHint={false}
        />
      </section>
    </>
  );
}


function tabCount(overview: NativeWorkspaceOverviewSnapshot | undefined, tab: NativeRuntimeTab): number | undefined {
  if (!overview) return undefined;
  if (tab === 'tracks') return overview.tracks.length;
  return overview.hosts.enabled || overview.compute.enabled ? overview.hosts.items.length + overview.compute.allocations.length : undefined;
}

export function NativeRuntimeView({ overview, swarmState, loading, error, busy = false, actionNotice, actionError, tab, onTab, onRefresh, actions, visible = true }: NativeRuntimeViewProps) {
  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let next: number | undefined;
    if (e.key === 'ArrowRight') next = (idx + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TABS.length - 1;
    if (next === undefined) return;
    e.preventDefault();
    const target = TABS[next]!;
    onTab(target.id);
    const parent = e.currentTarget.parentElement;
    parent?.querySelector<HTMLButtonElement>(`#nw-tab-${target.id}`)?.focus();
  };

  return (
    <div className="sw-native-ws nw-embedded">
      <header className="nw-head">
        <div className="nw-head-main">
          <h2 className="nw-title">
            <Layers size={15} aria-hidden /> Native runtime
          </h2>
          {overview ? (
            <div className="nw-head-pills">
              <span className="nw-pill" data-tone={overview.channel === 'v2' ? 'accent' : 'info'}>
                {overview.channel === 'v2' ? 'Release' : overview.channel}
              </span>
              <span className="nw-pill">
                Authoritative store:{' '}
                {overview.authoritativeStore === 'legacy-json'
                  ? 'legacy JSON'
                  : overview.authoritativeStore === 'sqlite'
                    ? 'SQLite (rooms)'
                    : 'rollback refused (export required)'}
              </span>
            </div>
          ) : null}
        </div>
        <div className="nw-head-actions">
          {overview ? (
            <time className="nw-updated" dateTime={overview.capturedAt} title={`Updated ${fmtDate(overview.capturedAt)}`}>
              Updated {relTime(overview.capturedAt)}
            </time>
          ) : null}
          <button type="button" className="btn sm ghost" onClick={onRefresh} disabled={loading || busy} title="Refresh the native runtime snapshot">
            <RefreshCw size={12} aria-hidden /> Refresh
          </button>
        </div>
      </header>

      <div className="nw-tabs" role="tablist" aria-label="Native runtime sections">
        {TABS.map((t, idx) => {
          const selected = tab === t.id;
          const count = tabCount(overview, t.id);
          return (
            <button
              key={t.id}
              id={`nw-tab-${t.id}`}
              type="button"
              role="tab"
              className="nw-tab"
              aria-selected={selected}
              aria-controls={`nw-panel-${t.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onTab(t.id)}
              onKeyDown={(e) => onTabKeyDown(e, idx)}
            >
              <span>{t.label}</span>
              {count !== undefined ? <span className="nw-tab-count">{count}</span> : null}
            </button>
          );
        })}
      </div>

      <div className="nw-body" role="tabpanel" id={`nw-panel-${tab}`} aria-labelledby={`nw-tab-${tab}`} tabIndex={0}>
        {error ? (
          <div className="nw-alert sy-bad" role="alert">
            <AlertTriangle size={15} aria-hidden />
            <div>
              <strong>Could not read the native runtime overview:</strong> {error}
            </div>
          </div>
        ) : null}
        {actionError ? (
          <div className="nw-alert sy-bad" role="alert">
            <AlertTriangle size={15} aria-hidden />
            <div>{actionError}</div>
          </div>
        ) : null}
        {actionNotice ? (
          <div className="nw-notice" role="status">
            <CheckCircle2 size={15} aria-hidden />
            <div>{actionNotice}</div>
          </div>
        ) : null}
        {loading && !overview ? (
          <div className="nw-loading ui-shimmer" role="status">
            Loading the native runtime overview…
          </div>
        ) : overview ? (
          <>
            {tab === 'tracks' ? <TracksTab tracks={overview.tracks} shadowDrift={overview.shadowDrift} swarmState={swarmState} busy={busy} actions={actions} /> : null}
            {tab === 'hosts' ? <HostsComputeTab overview={overview} visible={visible} /> : null}
          </>
        ) : !error ? (
          <div className="nw-empty">
            <p className="nw-empty-title">No native runtime snapshot loaded</p>
            <p className="nw-empty-note">Select Refresh to read Lattice Aspect&apos;s native runtime status.</p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The System panel's Native runtime view: reads only while shown; the one change it offers is clearing a quarantine. */
export function NativeRuntimeSection({ visible = true }: { visible?: boolean }) {
  const [overview, setOverview] = useState<NativeWorkspaceOverviewSnapshot>();
  const [swarmState, setSwarmState] = useState<SwarmStateResponse>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [actionNotice, setActionNotice] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [tab, setTab] = useState<NativeRuntimeTab>('tracks');
  const abortRef = useRef<AbortController | undefined>(undefined);

  const load = useCallback(() => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    void Promise.allSettled([api.nativeHostsOverview(ac.signal), api.swarmState(ac.signal)])
      .then(([overviewRes, swarmRes]) => {
        if (ac.signal.aborted) return;
        if (overviewRes.status === 'fulfilled') {
          setOverview(overviewRes.value);
          setError(undefined);
        } else {
          const err: unknown = overviewRes.reason;
          setError(err instanceof Error ? err.message : String(err));
        }
        if (swarmRes.status === 'fulfilled') setSwarmState(swarmRes.value);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
  }, []);

  useEffect(() => {
    if (!visible) {
      abortRef.current?.abort();
      return;
    }
    load();
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      load();
    }, OVERVIEW_POLL_MS);
    return () => {
      window.clearInterval(timer);
      abortRef.current?.abort();
    };
  }, [visible, load]);

  const actions: NativeRuntimeActions = {
    clearQuarantine: async (input) => {
      setBusy(true);
      setActionError(undefined);
      setActionNotice(undefined);
      try {
        await api.swarmClearQuarantine(input);
        setActionNotice(`${input.scope} is unblocked.`);
        load();
        return true;
      } catch (err: unknown) {
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        setBusy(false);
      }
    },
  };

  return <NativeRuntimeView overview={overview} swarmState={swarmState} loading={loading} error={error} busy={busy} actionNotice={actionNotice} actionError={actionError} tab={tab} onTab={setTab} onRefresh={load} actions={actions} visible={visible} />;
}
