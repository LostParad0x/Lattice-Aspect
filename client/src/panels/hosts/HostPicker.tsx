import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Cpu,
  FolderCheck,
  Info,
  Link2,
  Plus,
  RefreshCw,
  RotateCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Square,
  Unlink,
} from 'lucide-react';
import type { HeadlessHostCapabilities } from '@shared/native-architecture-contracts';
import { HostPairingModal } from './HostPairingModal';
import { HostRevokeConfirmModal } from './HostRevokeConfirmModal';
import { hostsApi } from './hosts-api';
import {
  formatHeadlessTransport,
  HEADLESS_HOST_SECURITY_BOUNDARY,
  type ExecutionHostTarget,
  type HeadlessHostCoordinatorStatus,
  type HeadlessHostStateEntry,
  type HeadlessOperationRecord,
  type HeadlessOperationState,
  type PairHeadlessHostInput,
  type ReconnectHostInput,
} from './types';
import './hosts.css';

type Tone = 'ok' | 'accent' | 'info' | 'warn' | 'bad' | 'off';

export type TruthfulHostConnectivityState = 'verified-online' | 'disconnected' | 'unknown' | 'degraded' | 'revoked';

export interface HostConnectivityDisplay {
  readonly state: TruthfulHostConnectivityState;
  readonly label: string;
  readonly tone: Tone;
  readonly selectable: boolean;
}

/**
 * Resolves truthful user-facing connectivity for a headless host.
 * NEVER labels a paired host with no active verified session as online; defaults to
 * Disconnected / Unknown until a live verified session confirms Verified online.
 */
export function resolveHostConnectivityDisplay(host: HeadlessHostStateEntry): HostConnectivityDisplay {
  if (host.status === 'revoked' || host.connectivity === 'revoked') {
    return { state: 'revoked', label: 'Revoked', tone: 'bad', selectable: false };
  }
  if (host.connectivity === 'unreachable') {
    return { state: 'disconnected', label: 'Disconnected', tone: 'bad', selectable: false };
  }
  if (host.connectivity === 'disconnected') {
    return { state: 'disconnected', label: 'Disconnected', tone: 'warn', selectable: false };
  }
  if (host.connectivity === 'degraded') {
    return { state: 'degraded', label: 'Degraded', tone: 'warn', selectable: false };
  }
  if (host.connectivity === 'unknown' || host.status === 'pending') {
    return { state: 'unknown', label: 'Unknown', tone: 'off', selectable: false };
  }
  if (host.status === 'paired' && host.hasActiveSession) {
    return { state: 'verified-online', label: 'Verified online', tone: 'ok', selectable: true };
  }
  return { state: 'unknown', label: 'Unknown', tone: 'off', selectable: false };
}

function formatHostPlatform(platform: HeadlessHostCapabilities['platform']): string {
  switch (platform) {
    case 'win32': return 'Windows';
    case 'linux': return 'Linux';
    case 'darwin': return 'macOS (untested)';
  }
}

const OPERATION_TONE: Record<HeadlessOperationState, Tone> = {
  submitting: 'info',
  starting: 'info',
  accepted: 'info',
  running: 'accent',
  completed: 'ok',
  failed: 'bad',
  stopped: 'off',
  uncertain_unreachable: 'bad',
  termination_uncertain: 'bad',
  not_received: 'warn',
};

export function formatHeadlessOperationState(state: HeadlessOperationState): string {
  switch (state) {
    case 'submitting': return 'Submitting';
    case 'starting': return 'Starting';
    case 'accepted': return 'Accepted';
    case 'running': return 'Running';
    case 'completed': return 'Completed';
    case 'failed': return 'Failed';
    case 'stopped': return 'Stopped';
    case 'uncertain_unreachable': return 'Status uncertain (host disconnected)';
    case 'termination_uncertain': return 'Termination needs check';
    case 'not_received': return 'Not received by host';
  }
}

function fingerprintShort(fp: string): string {
  return fp.length > 16 ? `${fp.slice(0, 16)}…` : fp;
}

export interface HostPickerViewProps {
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly status?: HeadlessHostCoordinatorStatus;
  readonly capabilitiesByHost?: Readonly<Record<string, HeadlessHostCapabilities>>;
  readonly selectedTarget: ExecutionHostTarget;
  readonly onSelectTarget?: (target: ExecutionHostTarget) => void;
  readonly loading?: boolean;
  readonly busy?: string;
  readonly error?: string;
  readonly notice?: string;
  readonly showEnvHint?: boolean;
  readonly remoteInfraDeployed?: boolean;
  readonly onRefresh?: () => void;
  readonly onOpenPair?: () => void;
  readonly onRequestRevoke?: (host: HeadlessHostStateEntry) => void;
  readonly onDisconnect?: (hostId: string) => void;
  readonly onReconnect?: (hostId: string, options?: ReconnectHostInput) => void;
  readonly onBumpEpoch?: (hostId: string) => void;
  readonly onVerifyOperation?: (operationId: string) => void;
  readonly onStopOperation?: (operationId: string) => void;
}

/**
 * Pure WP-6 Remote Execution Host Picker & Custody View.
 * Opening or rendering this view NEVER starts, pairs, disconnects, reconciles, or revokes any host.
 */
export function HostPickerView({
  enabled,
  disabledReason,
  status,
  capabilitiesByHost = {},
  selectedTarget,
  onSelectTarget,
  loading = false,
  busy,
  error,
  notice,
  showEnvHint = false,
  remoteInfraDeployed,
  onRefresh,
  onOpenPair,
  onRequestRevoke,
  onDisconnect,
  onReconnect,
  onBumpEpoch,
  onVerifyOperation,
  onStopOperation,
}: HostPickerViewProps) {
  const [tunnelEndpoints, setTunnelEndpoints] = useState<Record<string, string>>({});
  const hosts = status?.hosts ?? [];
  const operations = status?.operations ?? [];
  const uncertainOps = operations.filter(
    (op) => op.state === 'uncertain_unreachable' || op.state === 'termination_uncertain',
  );
  const disconnectedHosts = hosts.filter((h) => {
    const conn = resolveHostConnectivityDisplay(h);
    return conn.state === 'disconnected' && h.status !== 'revoked';
  });
  const disconnectedCount = Math.max(status?.summary.unreachableCount ?? 0, disconnectedHosts.length);
  const uncertainReasonLabel = uncertainOps.every((op) => op.state === 'termination_uncertain')
    ? 'termination needs check'
    : uncertainOps.some((op) => op.state === 'termination_uncertain')
      ? 'host disconnected / termination needs check'
      : 'host disconnected';
  const remoteDeployed = Boolean(remoteInfraDeployed ?? status?.summary.remoteInfraDeployed);
  const viewReadOnly = !onOpenPair && !onDisconnect && !onReconnect && !onBumpEpoch && !onRequestRevoke;

  return (
    <section className="hp-root" aria-label="Execution Host Picker">
      <div className="hp-head">
        <h3 className="hp-title">
          <Server size={15} aria-hidden /> Execution Hosts
        </h3>
        <div className="hp-actions">
          <span className="hp-pill" data-tone={enabled ? 'ok' : 'off'}>
            {enabled ? 'Enabled' : 'Off (default)'}
          </span>
          <span className="hp-pill" data-tone={remoteDeployed ? 'ok' : 'info'}>
            {remoteDeployed ? 'Remote hosts active' : 'No remote hosts deployed'}
          </span>
          {onRefresh ? (
            <button type="button" className="btn sm" onClick={onRefresh} disabled={loading || !!busy}>
              <RefreshCw size={12} aria-hidden /> Refresh
            </button>
          ) : null}
          {enabled && onOpenPair ? (
            <button type="button" className="btn primary sm" onClick={onOpenPair} disabled={!!busy}>
              <Plus size={12} aria-hidden /> Pair host
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="hp-banner" data-tone="danger" role="alert">
          <AlertTriangle size={15} aria-hidden />
          <span>{error}</span>
        </div>
      ) : null}

      {notice ? (
        <div className="hp-banner" data-tone="ok" role="status">
          <ShieldCheck size={15} aria-hidden />
          <span>{notice}</span>
        </div>
      ) : null}

      {!enabled ? (
        <div className="hp-section" aria-label="Other PCs are off">
          <div className="hp-banner" data-tone="info" role="status">
            <Info size={15} aria-hidden />
            <div>
              <strong>Running agents on another PC is off.</strong>{' '}
              {disabledReason ?? 'Everything runs on this PC.'}{' '}
              {showEnvHint ? (
                <>
                  Enable <code className="hp-code">LATTICE_NATIVE_HEADLESS_HOST=on</code> explicitly to pair a
                  standalone <code className="hp-code">lattice-host</code>.
                </>
              ) : (
                'To use another PC, turn this on in Settings, then pair it here.'
              )}
            </div>
          </div>

          <ul className="hp-list" role="radiogroup" aria-label="Where agents run">
            <li className="hp-card" data-selected="true">
              <div className="hp-card-head">
                <label className="hp-card-pick">
                  <input type="radio" name="execution-host-target" checked readOnly />
                  <span className="hp-card-name">This PC (Local Default)</span>
                </label>
                <div className="hp-badges">
                  <span className="hp-pill" data-tone="ok">Local active</span>
                  <span className="hp-pill" data-tone="info" data-host-badge="read-only">Read-only</span>
                  <span className="hp-pill" data-tone="off">Remote pairing disabled</span>
                </div>
              </div>
              <p className="hp-note">
                Safe local-only fallback active. Opening this view never pairs, starts, or connects to any remote host.
              </p>
            </li>
          </ul>
        </div>
      ) : (
        <>
          {uncertainOps.length > 0 ? (
            <div className="hp-banner" data-tone="danger" role="alert">
              <ShieldAlert size={16} aria-hidden />
              <div>
                <strong>
                  {uncertainOps.length} remote {uncertainOps.length === 1 ? 'operation has' : 'operations have'} an
                  uncertain status ({uncertainReasonLabel}).
                </strong>{' '}
                Lattice Aspect never sends work that changes things again without checking, and never reports these as
                finished or stopped when it doesn’t know. Reconnect the host and update it first.
              </div>
            </div>
          ) : null}

          {disconnectedHosts.length > 0 && uncertainOps.length === 0 ? (
            <div className="hp-banner" data-tone="warn" role="status">
              <AlertTriangle size={15} aria-hidden />
              <span>
                {disconnectedHosts.length} paired {disconnectedHosts.length === 1 ? 'host is' : 'hosts are'} currently
                disconnected. Click <strong>Reconnect and update</strong> once it’s back online.
              </span>
            </div>
          ) : null}

          <div className="hp-section" aria-label="Where agents run">
            <div className="hp-section-head">
              <h4 className="hp-section-title">
                <Cpu size={13} aria-hidden /> Execution Target Picker
              </h4>
              <span className="hp-meta">
                {status?.summary.pairedCount ?? 0} paired · {disconnectedCount} disconnected ·{' '}
                {status?.summary.revokedCount ?? 0} revoked · {status?.summary.activeTokenCount ?? 0} active sessions
              </span>
            </div>

            <ul className="hp-list" role="radiogroup" aria-label="Where agents run">
              <li className="hp-card" data-selected={selectedTarget === 'local' ? 'true' : 'false'}>
                <div className="hp-card-head">
                  <label className="hp-card-pick">
                    <input
                      type="radio"
                      name="execution-host-target"
                      checked={selectedTarget === 'local'}
                      onChange={() => onSelectTarget?.('local')}
                    />
                    <span className="hp-card-name">This PC (Local Default)</span>
                  </label>
                  <div className="hp-badges">
                    <span className="hp-pill" data-tone="ok">Local</span>
                    <span className="hp-pill" data-tone="info">Zero network hop</span>
                  </div>
                </div>
                <p className="hp-note">
                  Runs directly on this PC.
                </p>
              </li>

              {hosts.map((host) => {
                const targetKey: ExecutionHostTarget = `host:${host.hostId}`;
                const conn = resolveHostConnectivityDisplay(host);
                const selectable = conn.selectable && !host.readOnly;
                const caps = capabilitiesByHost[host.hostId];
                const isMac = caps?.platform === 'darwin';
                const isReadOnly = Boolean(host.readOnly || viewReadOnly);
                return (
                  <li key={host.hostId} className="hp-card" data-selected={selectedTarget === targetKey ? 'true' : 'false'}>
                    <div className="hp-card-head">
                      <label className="hp-card-pick">
                        <input
                          type="radio"
                          name="execution-host-target"
                          checked={selectedTarget === targetKey}
                          disabled={!selectable}
                          onChange={() => onSelectTarget?.(targetKey)}
                        />
                        <span className="hp-card-name">{host.label}</span>
                      </label>
                      <div className="hp-badges">
                        <span className="hp-pill" data-tone={conn.tone} data-connectivity-state={conn.state}>
                          {conn.label}
                        </span>
                        <span className="hp-pill" data-tone="accent">Session generation {host.fencingEpoch}</span>
                        <span className="hp-pill" data-tone={host.hasActiveSession ? 'ok' : 'off'}>
                          {host.hasActiveSession ? 'Verified session active' : 'No active session'}
                        </span>
                        {isReadOnly ? (
                          <span className="hp-pill" data-tone="info" data-host-badge="read-only">Read-only</span>
                        ) : null}
                        {host.isStandIn ? (
                          <span className="hp-pill" data-tone="info" data-host-badge="stand-in">Stand-in</span>
                        ) : null}
                        <span className="hp-pill" data-tone="info">{formatHeadlessTransport(host.transport)}</span>
                        {caps ? (
                          <span className="hp-pill" data-tone={isMac ? 'warn' : 'info'}>
                            {formatHostPlatform(caps.platform)}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="hp-meta">
                      Host <code className="hp-code">{host.hostId}</code> · Fingerprint{' '}
                      <code className="hp-code">{fingerprintShort(host.keyFingerprint)}</code>
                      {caps ? ` · Providers: ${caps.providers.join(', ')}` : ''}
                      {caps?.supportsJobCustody ? ' · Programs tracked' : ''}
                    </div>

                    <div className="hp-roots" aria-label={`Allowed folders for ${host.label}`}>
                      <span className="hp-pill" data-tone="ok">
                        <FolderCheck size={11} aria-hidden /> Allowed folders ({host.allowedRoots.length}{' '}
                        {host.allowedRoots.length === 1 ? 'root' : 'roots'})
                      </span>
                      {host.allowedRoots.map((root) => (
                        <code key={root} className="hp-code">{root}</code>
                      ))}
                    </div>

                    {host.status === 'revoked' && host.revocationReason ? (
                      <p className="hp-note">Revoked: {host.revocationReason}</p>
                    ) : null}

                    {host.status !== 'revoked' && !isReadOnly ? (
                      <div className="hp-card-foot">
                        <span className="hp-meta">
                          Zero ambient credentials · Allowed environment variables only
                        </span>
                        <div className="hp-actions">
                          {conn.state === 'disconnected' || conn.state === 'unknown' || conn.state === 'degraded' ? (
                            <>
                              {onReconnect ? (
                                <input
                                  type="url"
                                  className="hp-input hp-inline-input"
                                  value={tunnelEndpoints[host.hostId] ?? ''}
                                  onChange={(e) => setTunnelEndpoints((prev) => ({ ...prev, [host.hostId]: e.target.value }))}
                                  placeholder="Tunnel address on this PC (optional)"
                                  aria-label={`Optional tunnel address for ${host.label}`}
                                  disabled={!!busy}
                                />
                              ) : null}
                              <button
                                type="button"
                                className="btn sm"
                                disabled={!!busy || !onReconnect}
                                onClick={() => {
                                  const ep = (tunnelEndpoints[host.hostId] ?? '').trim();
                                  onReconnect?.(host.hostId, ep ? { endpoint: ep } : undefined);
                                }}
                              >
                                <Link2 size={12} aria-hidden />{' '}
                                {busy === `reconnect:${host.hostId}` ? 'Updating…' : 'Reconnect and update'}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn sm"
                              disabled={!!busy || !onDisconnect}
                              onClick={() => onDisconnect?.(host.hostId)}
                            >
                              <Unlink size={12} aria-hidden />{' '}
                              {busy === `disconnect:${host.hostId}` ? 'Marking…' : 'Mark disconnected'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn sm"
                            disabled={!!busy || !host.hasActiveSession || !onBumpEpoch}
                            onClick={() => onBumpEpoch?.(host.hostId)}
                          >
                            <RotateCw size={12} aria-hidden />{' '}
                            {busy === `epoch:${host.hostId}` ? 'Invalidating…' : 'Invalidate older sessions'}
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            disabled={!!busy || !onRequestRevoke}
                            onClick={() => onRequestRevoke?.(host)}
                          >
                            <ShieldAlert size={12} aria-hidden /> Revoke
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>

          {operations.length > 0 ? (
            <div className="hp-section" aria-label="Remote host operations">
              <div className="hp-section-head">
                <h4 className="hp-section-title">Remote Operations ({operations.length})</h4>
                <span className="hp-meta">
                  {uncertainOps.length > 0 ? `${uncertainOps.length} uncertain` : 'All up to date'}
                </span>
              </div>
              <ul className="hp-op-list">
                {operations.map((op) => (
                  <RemoteOperationRow
                    key={op.operationId}
                    op={op}
                    busy={busy}
                    onVerify={onVerifyOperation}
                    onStop={onStopOperation}
                  />
                ))}
              </ul>
            </div>
          ) : null}
        </>
      )}

      <div className="hp-section" aria-label="Security and limits">
        <div className="hp-section-head">
          <h4 className="hp-section-title">
            <ShieldCheck size={13} aria-hidden /> Security and limits
          </h4>
          <span className="hp-pill" data-tone="warn">macOS: untested</span>
        </div>
        <div className="hp-boundary-grid">
          {HEADLESS_HOST_SECURITY_BOUNDARY.map((item) => (
            <div key={item.id} className="hp-boundary-item">
              <span className="hp-boundary-label">{item.label}</span>
              <span className="hp-boundary-detail">{item.detail}</span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function RemoteOperationRow({
  op,
  busy,
  onVerify,
  onStop,
}: {
  readonly op: HeadlessOperationRecord;
  readonly busy?: string;
  readonly onVerify?: (operationId: string) => void;
  readonly onStop?: (operationId: string) => void;
}) {
  const actionable = op.state === 'submitting'
    || op.state === 'starting'
    || op.state === 'accepted'
    || op.state === 'running'
    || op.state === 'uncertain_unreachable'
    || op.state === 'termination_uncertain';
  return (
    <li className="hp-op-row">
      <div className="hp-op-main">
        <div className="hp-badges">
          <code className="hp-code">{op.operationId}</code>
          <span className="hp-pill" data-tone={OPERATION_TONE[op.state]}>
            {formatHeadlessOperationState(op.state)}
          </span>
          <span className="hp-pill" data-tone="info">{op.provider}</span>
          <span className="hp-pill" data-tone="off">Generation {op.fencingEpoch}</span>
        </div>
        <span className="hp-meta">
          Host <code className="hp-code">{op.hostId}</code> · Worktree <code className="hp-code">{op.worktreePath}</code>
          {op.error ? ` · ${op.error}` : ''}
        </span>
      </div>
      {actionable && (onVerify || onStop) ? (
        <div className="hp-actions">
          {onVerify ? (
            <button
              type="button"
              className="btn sm"
              disabled={!!busy}
              onClick={() => onVerify(op.operationId)}
            >
              <RefreshCw size={11} aria-hidden /> {busy === `verify:${op.operationId}` ? 'Verifying…' : 'Check and update'}
            </button>
          ) : null}
          {onStop ? (
            <button
              type="button"
              className="btn sm"
              disabled={!!busy}
              onClick={() => onStop(op.operationId)}
            >
              <Square size={11} aria-hidden /> {busy === `stop:${op.operationId}` ? 'Stopping…' : 'Stop'}
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export interface HeadlessHostManagerProps {
  readonly visible?: boolean;
  readonly selectedTarget?: ExecutionHostTarget;
  readonly onSelectTarget?: (target: ExecutionHostTarget) => void;
  readonly initialEnabled?: boolean;
  readonly initialDisabledReason?: string;
  readonly initialStatus?: HeadlessHostCoordinatorStatus;
  readonly showEnvHint?: boolean;
  readonly remoteInfraDeployed?: boolean;
  readonly fetchOnMount?: boolean;
}

/**
 * Stateful WP-6 Headless Host Manager connected to `server/headless-host/routes.ts`.
 * Viewing performs read-only `GET /api/headless-hosts/status` only; every mutating action requires
 * explicit user submission and per-boot owner approval token.
 */
export function HeadlessHostManager({
  visible = true,
  selectedTarget: controlledTarget,
  onSelectTarget,
  initialEnabled = false,
  initialDisabledReason,
  initialStatus,
  showEnvHint = false,
  remoteInfraDeployed,
  fetchOnMount = initialEnabled,
}: HeadlessHostManagerProps) {
  const [internalTarget, setInternalTarget] = useState<ExecutionHostTarget>('local');
  const [enabled, setEnabled] = useState(initialEnabled);
  const [disabledReason, setDisabledReason] = useState<string | undefined>(initialDisabledReason);
  const [status, setStatus] = useState<HeadlessHostCoordinatorStatus | undefined>(initialStatus);
  const [capabilitiesByHost, setCapabilitiesByHost] = useState<Record<string, HeadlessHostCapabilities>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [pairOpen, setPairOpen] = useState(false);
  const [pairError, setPairError] = useState<string>();
  const [revokeTarget, setRevokeTarget] = useState<HeadlessHostStateEntry>();
  const [revokeError, setRevokeError] = useState<string>();

  const selectedTarget = controlledTarget ?? internalTarget;
  const selectTarget = (t: ExecutionHostTarget) => {
    setInternalTarget(t);
    onSelectTarget?.(t);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hostsApi.getStatus();
      setEnabled(res.enabled);
      setDisabledReason(res.disabledReason);
      setStatus(res.status);
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (visible && fetchOnMount) {
      void load();
      return;
    }
    if (!fetchOnMount) {
      setEnabled(initialEnabled);
      setDisabledReason(initialDisabledReason);
      setStatus(initialStatus);
      setError(undefined);
    }
  }, [visible, fetchOnMount, initialEnabled, initialDisabledReason, initialStatus, load]);

  const handlePair = async (input: PairHeadlessHostInput) => {
    setBusy('pair');
    setPairError(undefined);
    setNotice(undefined);
    try {
      const res = await hostsApi.pairHost(input);
      setCapabilitiesByHost((prev) => ({ ...prev, [res.host.hostId]: res.capabilities }));
      setPairOpen(false);
      setNotice(`Paired host "${res.host.label}" (${res.host.hostId}) at session generation ${res.host.fencingEpoch}.`);
      await load();
    } catch (err) {
      setPairError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleRevoke = async (hostId: string, reason: string) => {
    setBusy(`revoke:${hostId}`);
    setRevokeError(undefined);
    setNotice(undefined);
    try {
      const res = await hostsApi.revokeHost(hostId, reason);
      setRevokeTarget(undefined);
      if (selectedTarget === `host:${hostId}`) selectTarget('local');
      setNotice(
        res.remoteNotified
          ? `Revoked host ${hostId}; remote host notified immediately.`
          : `Revoked host ${hostId} locally; remote host was unreachable and any active operations are marked uncertain.`,
      );
      await load();
    } catch (err) {
      setRevokeError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleDisconnect = async (hostId: string) => {
    setBusy(`disconnect:${hostId}`);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await hostsApi.disconnectHost(hostId, 'Marked disconnected from Execution Host Picker');
      if (selectedTarget === `host:${hostId}`) selectTarget('local');
      const count = res.transitionedOperationIds?.length ?? res.markedUncertainCount ?? 0;
      setNotice(
        `Marked ${hostId} disconnected (${count} in-flight ${count === 1 ? 'operation' : 'operations'} marked uncertain).`,
      );
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleReconnect = async (hostId: string, options?: ReconnectHostInput) => {
    setBusy(`reconnect:${hostId}`);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await hostsApi.reconnectHost(hostId, options);
      const stillUncertain = res.stillUncertainIds?.length ?? res.stillUncertainCount ?? 0;
      setNotice(
        res.executionRestored === false
          ? `Checked ${hostId}, but it can’t run agents yet: ${res.reconciledCount} sorted out, ${stillUncertain} still unclear.`
          : `Updated ${hostId}: ${res.reconciledCount} sorted out, ${stillUncertain} still unclear.`,
      );
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleBumpEpoch = async (hostId: string) => {
    setBusy(`epoch:${hostId}`);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await hostsApi.bumpEpoch(hostId);
      setNotice(`Invalidated older sessions for ${res.hostId} (now generation ${res.fencingEpoch}).`);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleVerifyOperation = async (operationId: string) => {
    setBusy(`verify:${operationId}`);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await hostsApi.getOperation(operationId, true);
      setNotice(`Verified ${operationId}: ${formatHeadlessOperationState(res.operation.state)}.`);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleStopOperation = async (operationId: string) => {
    setBusy(`stop:${operationId}`);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await hostsApi.stopOperation(operationId, 'Stopped by owner from Execution Host Picker');
      setNotice(
        res.stopped && res.identityVerified
          ? `Stopped ${operationId} (process identity verified).`
          : `Stop could not be verified for ${operationId}: ${formatHeadlessOperationState(res.operation.state)}.`,
      );
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <>
      <HostPickerView
        enabled={enabled}
        disabledReason={disabledReason}
        status={status}
        capabilitiesByHost={capabilitiesByHost}
        selectedTarget={selectedTarget}
        onSelectTarget={selectTarget}
        loading={loading}
        busy={busy}
        error={error}
        notice={notice}
        showEnvHint={showEnvHint}
        remoteInfraDeployed={remoteInfraDeployed}
        onRefresh={() => void load()}
        onOpenPair={() => { setPairError(undefined); setPairOpen(true); }}
        onRequestRevoke={(host) => { setRevokeError(undefined); setRevokeTarget(host); }}
        onDisconnect={(hostId) => void handleDisconnect(hostId)}
        onReconnect={(hostId, opts) => void handleReconnect(hostId, opts)}
        onBumpEpoch={(hostId) => void handleBumpEpoch(hostId)}
        onVerifyOperation={(opId) => void handleVerifyOperation(opId)}
        onStopOperation={(opId) => void handleStopOperation(opId)}
      />
      <HostPairingModal
        open={pairOpen}
        busy={busy === 'pair'}
        error={pairError}
        onClose={() => setPairOpen(false)}
        onSubmit={handlePair}
      />
      <HostRevokeConfirmModal
        host={revokeTarget}
        busy={revokeTarget ? busy === `revoke:${revokeTarget.hostId}` : false}
        error={revokeError}
        onClose={() => setRevokeTarget(undefined)}
        onConfirm={handleRevoke}
      />
    </>
  );
}
