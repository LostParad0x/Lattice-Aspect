import { moduleOn } from '../modules';
import { useApp } from '../store';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Activity, Boxes, Cpu, Gauge, HardDrive, Hourglass, Layers, MemoryStick, Server, TriangleAlert } from 'lucide-react';
import type { PanelProps } from './types';
import { api, type HealthInfo, type NativeHostsStatusInfo, type ProviderV3StatusInfo } from '../api';
import type { NativeTrackRolloutState, NativeTrackRow, RuntimeHostSessionRouteReason } from '@shared/native-architecture-contracts';
import { wsApi, type ResourceReading } from '../workspaces/api';
import { useNativeHostsStatus } from '../workspaces/ideQueries';
import { describeProviderV3, resolveProviderV3Status } from '../workspaces/providerV3Status';
import { relTime } from '../components/ui';
import { CrewUsageSection } from '../platform/CrewUsage';
import { ClaudeStatusLineSection } from '../platform/ClaudeStatusLine';
import { fmtBytes } from './util';
import type { ProviderStatus } from '@shared/types';
import { runtimeChoice } from '../agents/capability';
import { LOCAL_RUNTIME_LABEL } from '@shared/local-runtimes';
import type { RuntimeRow, RuntimeVersionSeen, RuntimesReport } from '@shared/runtimes';
import type { RuntimeDetectionReport, SignedIn } from '@shared/runtime-contract';
import type { LeaseReport } from '@shared/leases';
import { useRuntimeDetection, useRuntimes } from '../agents/runtimes';
import { checkAgentUpdates, ToolUpdate, useAgentUpdates } from '../agents/updates';
import type { AgentUpdateReport } from '@shared/agent-updates';
import { NebulaRules } from '../teams/permissions';
import { CheckoutsSection } from './CheckoutsSection';
import { HealthSection } from '../workspaces/Health';
import { ReleaseSettings } from '../components/ReleaseUpdates';
import './platform.css';

/**
 * System: first the Health list (upgrade plan 1.7, 2026-11-10: every check Agentic OS keeps on what it depends on, what
 * is failing or warning first, each with its fix line; workspaces/Health.tsx), then
 * the service's health and the providers it found, each crew member's usage and limits as its provider reports
 * them (2026-10-24), the managed runtimes (wave 5 P3, 2026-11-05: found version, pin, Nebula's rules and the latest real
 * turn recorded), the heavy jobs that hold this PC's lease (upgrade plan 1.1, 2026-11-10), every project's checkouts and
 * the install snapshots (upgrade plan 1.6, CheckoutsSection.tsx), and, apart from all of them,
 * this PC's measured resources. Readings come from the service (CPU from two samples, memory, the data drive, its own
 * process) every few seconds while the panel is shown; anything it cannot measure is listed as not measured, never
 * estimated.
 */

const POLL_MS = 3000;
const LEASE_POLL_MS = 5000;
const KEEP = 60;

export function ProviderLayerRow({ status, error }: { status?: ProviderV3StatusInfo; error?: string }) {
  const info = describeProviderV3(status, error);
  if (!info) return null;
  const cls = info.tone === 'ok' ? 'sy-ok' : info.tone === 'bad' ? 'sy-bad' : info.tone === 'warn' ? 'sy-warn' : 'faint';
  return (
    <>
      <dt>Agent connections</dt>
      <dd className={cls} title={info.title}>
        {info.label}
        {info.detail ? (info.tone === 'bad' ? ` — ${info.detail}` : <span className="faint"> · {info.detail}</span>) : null}
      </dd>
    </>
  );
}

// the runtime detail (rollout tracks, hosts and compute) moved here from the Swarm place on 2026-12-09; loaded on demand
const NativeRuntimeSection = lazy(() => import('./NativeRuntimeSection').then((m) => ({ default: m.NativeRuntimeSection })));

const TRACK_STATE_META: Record<NativeTrackRolloutState, { label: string; cls: string }> = {
  'live-in-v2': { label: 'Live here', cls: 'sw-badge sy-ok' },
  'live-behind-switch': { label: 'Live (behind switch)', cls: 'sw-badge sy-ok' },
  ready: { label: 'Ready', cls: 'sw-badge' },
  'built-not-live': { label: 'Built, not live', cls: 'sw-badge' },
  fallback: { label: 'Fallback', cls: 'sw-badge sy-warn' },
  error: { label: 'Error', cls: 'sw-badge sy-bad' },
  off: { label: 'Off', cls: 'sw-badge faint' },
};

/**
 * System › Native architecture (WP-8, Orion Condition 1): honest read-only status of every rollout track (A1–G)
 * from `GET /api/native-hosts/status`, with the full runtime detail (tracks, quarantined scopes, hosts and compute;
 * NativeRuntimeSection.tsx) behind a Show button since 2026-12-09. Opening it starts, sends, or grants nothing.
 */
function formatAgeShort(ageMs: number | undefined): string | undefined {
  if (ageMs === undefined || !Number.isFinite(ageMs) || ageMs < 0) return undefined;
  const sec = Math.floor(ageMs / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

const RUNTIME_HOST_SESSION_REASON_LABEL: Record<RuntimeHostSessionRouteReason, string> = {
  'runtime-host': 'Routed to out-of-process runtime host',
  'explicit-local-driver': 'Explicitly requested in-process driver',
  'runtime-host-off': 'Runtime host switch is off',
  'routing-switch-off': 'Runtime host routing switch is off',
  'runtime-host-unavailable': 'Runtime host unavailable (fallback)',
  'phase0-host-unavailable': 'Phase 0 runtime host unavailable (fallback)',
  'unsupported-host-capability': 'Unsupported host capability (fallback)',
  'forked-in-process': 'Forked session stays in-process',
};

export function NativeArchitectureSection({
  tracks,
  shadowDb,
  runtimeHost,
  error,
  detail,
}: {
  tracks?: readonly NativeTrackRow[];
  shadowDb?: NativeHostsStatusInfo['shadowDb'];
  runtimeHost?: NativeHostsStatusInfo['runtimeHost'];
  error?: string;
  /** The full runtime detail, shown only while the person has it open (it reads only then). */
  detail?: () => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const agentDrift = shadowDb?.agentDrift;
  const roomsDrift = shadowDb?.roomsDrift;
  const importIncomplete = Boolean(shadowDb?.enabled && agentDrift && !agentDrift.importCompleted);
  const agentAge = formatAgeShort(agentDrift?.ageMs);
  const roomsAge = formatAgeShort(roomsDrift?.ageMs);
  return (
    <section className="sy-sec" aria-label="Technical details">
      <h3>
        <Layers size={13} aria-hidden /> Technical details
      </h3>
      {detail ? (
        <div className="tl-row">
          <button type="button" className="btn sm ghost" aria-expanded={open} onClick={() => setOpen((v) => !v)} title="Shows the state of each part, quarantined runtime-host scopes, headless hosts and compute. Opening it starts nothing.">
            {open ? 'Hide more details' : 'Show more details'}
          </button>
        </div>
      ) : null}
      {detail && open ? <Suspense fallback={<p className="faint">Loading…</p>}>{detail()}</Suspense> : null}
      {importIncomplete && agentDrift ? (
        <p className="sy-warn" role="status">
          <TriangleAlert size={12} aria-hidden /> Copying agents into the new database at startup:{' '}
          {agentDrift.importInProgress || agentDrift.lastImportStatus === 'running' ? 'in progress' : `incomplete (${agentDrift.lastImportStatus ?? 'idle'})`}
          {agentDrift.importProcessedSessions !== undefined && agentDrift.importTotalSessions !== undefined
            ? ` (${agentDrift.importProcessedSessions}/${agentDrift.importTotalSessions} sessions)`
            : ''}
        </p>
      ) : null}
      {(agentAge || roomsAge) ? (
        <p className="faint tiny">
          Database comparison last run:
          {agentAge ? ` agents ${agentAge}` : ''}
          {agentAge && roomsAge ? ' ·' : ''}
          {roomsAge ? ` rooms ${roomsAge}` : ''}
        </p>
      ) : null}
      {error ? (
        <p className="sy-warn" role="status">
          <TriangleAlert size={12} aria-hidden /> Technical details unavailable: {error}
        </p>
      ) : null}
      {!tracks && !error ? <p className="faint">Checking…</p> : null}
      {tracks && tracks.length > 0 ? (
        <ul className="pf-crew" aria-label="Parts and their state">
          {tracks.map((track) => {
            const meta = TRACK_STATE_META[track.state];
            return (
              <li key={track.id} className="pf-member">
                <div className="pf-member-head">
                  <b>{track.label}</b>
                  <span className="faint tiny">{track.wp}</span>
                  <span className="grow" />
                  <span className={meta.cls}>{meta.label}</span>
                </div>
                <p className="faint tiny">
                  {track.summary}
                  {track.switchName ? (
                    <>
                      {' · '}
                      <code>{track.switchName}</code>
                    </>
                  ) : null}
                </p>
                {track.detail ? <p className="faint tiny">{track.detail}</p> : null}
                {track.survivalNote ? <p className="faint tiny">{track.survivalNote}</p> : null}
                {track.id === 'A2-runtime-host' && runtimeHost?.enabled && runtimeHost.sessions && runtimeHost.sessions.length > 0 ? (
                  <ul className="faint tiny" aria-label="Runtime host session routing">
                    {runtimeHost.sessions.map((s) => {
                      const routeLabel = s.route === 'runtime-host'
                        ? 'Runtime host'
                        : s.inProcessFallback
                          ? 'In-process (fallback)'
                          : 'In-process';
                      const routeCls = s.route === 'runtime-host'
                        ? 'sw-badge sy-ok'
                        : s.inProcessFallback
                          ? 'sw-badge sy-warn'
                          : 'sw-badge';
                      const reasonLabel = RUNTIME_HOST_SESSION_REASON_LABEL[s.reason] ?? s.reason;
                      return (
                        <li key={s.sessionId}>
                          <code>{s.sessionId}</code> · {s.provider}{' '}
                          <span className={routeCls}>{routeLabel}</span> · {reasonLabel}
                          {s.detail ? ` — ${s.detail}` : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

export default function SystemPanel({ visible }: PanelProps) {
  const [health, setHealth] = useState<HealthInfo>();
  const [healthError, setHealthError] = useState<string>();
  const [providers, setProviders] = useState<ProviderStatus[]>();
  const [reading, setReading] = useState<ResourceReading>();
  const [readError, setReadError] = useState<string>();
  const [history, setHistory] = useState<Array<{ cpu: number | null; mem: number }>>([]);
  const showDiagnostics = health?.releaseInstall === false;
  const { data: nativeHosts, error: nativeHostsError } = useNativeHostsStatus(visible && showDiagnostics);

  useEffect(() => {
    if (!visible) return;
    let live = true;
    const tick = () => {
      void api
        .health()
        .then((h) => live && (setHealth(h), setHealthError(undefined)))
        .catch((err) => live && setHealthError((err as Error).message));
      void api
        .providers()
        .then((p) => live && setProviders(p))
        .catch(() => undefined);
    };
    tick();
    const t = window.setInterval(tick, 30_000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [visible]);

  // resources are read only while the panel is shown (a hidden panel costs nothing)
  useEffect(() => {
    if (!visible) return;
    let live = true;
    const read = () => {
      if (document.visibilityState !== 'visible') return;
      void wsApi
        .resources()
        .then((r) => {
          if (!live) return;
          setReading(r);
          setReadError(undefined);
          setHistory((h) => [...h, { cpu: r.cpu.percent, mem: r.memory.usedPercent }].slice(-KEEP));
        })
        .catch((err) => live && setReadError((err as Error).message));
    };
    read();
    const t = window.setInterval(read, POLL_MS);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [visible]);

  const cpuSeries = useMemo(() => history.map((h) => h.cpu), [history]);
  const memSeries = useMemo(() => history.map((h) => h.mem), [history]);
  const r = reading;
  return (
    <div className="sw-fill sw-system">
      <div className="tl-scroll sy-body" tabIndex={0} aria-label="System readings">
        <HealthSection visible={visible} />
        <ReleaseSettings visible={visible} />

        <section className="sy-sec" aria-label="Service health">
          <h3>
            <Server size={13} aria-hidden /> Lattice Aspect service
          </h3>
          {healthError ? (
            <p className="sy-bad" role="alert">
              <TriangleAlert size={12} aria-hidden /> Not reachable: {healthError}
            </p>
          ) : health ? (
            <dl className="sy-dl">
              <dt>Status</dt>
              <dd className={health.ok ? 'sy-ok' : 'sy-bad'}>{health.ok ? 'Running' : 'Reporting a problem'}</dd>
              <dt>Version</dt>
              <dd>{health.version}</dd>
              {showDiagnostics && <ProviderLayerRow status={resolveProviderV3Status(nativeHosts)} error={nativeHostsError} />}
              <dt>Operating system</dt>
              <dd>{health.platform === 'win32' ? 'Windows' : health.platform}</dd>
              <dt>Data</dt>
              <dd className="sy-path" title={health.dataDir}>
                {health.dataDir}
              </dd>
              <dt>Notes folder</dt>
              <dd className={health.vault.available ? '' : 'sy-warn'}>{health.vault.available ? 'Found (the app only reads it)' : 'Not set up yet'}</dd>
              <dt>Checked</dt>
              <dd>{relTime(health.time)}</dd>
            </dl>
          ) : (
            <p className="faint">Checking…</p>
          )}
          {providers ? (
            <div className="sy-providers">
              {providers.map((p) => (
                <span key={p.provider} className={`sw-badge${p.available ? ' sy-ok' : ' sy-warn'}`} title={`${p.displayName}${p.version ? ` ${p.version}` : ''}: ${p.available ? 'found' : 'not found'} (checked ${relTime(p.checkedAt)})`}>
                  {p.displayName} {p.available ? (p.version ?? 'found') : 'not found'}
                </span>
              ))}
            </div>
          ) : null}
        </section>

        {showDiagnostics && <NativeArchitectureSection tracks={nativeHosts?.tracks} shadowDb={nativeHosts?.shadowDb} runtimeHost={nativeHosts?.runtimeHost} error={nativeHostsError} detail={() => <NativeRuntimeSection visible={visible} />} />}

        {showDiagnostics && <LeasesSection visible={visible} />}

        <CheckoutsSection visible={visible} showSnapshots={showDiagnostics} />

        <RuntimesSection visible={visible} />

        <CrewUsageSection visible={visible} />
        <ClaudeStatusLineSection visible={visible} />

        <section className="sy-sec" aria-label="This PC's resources">
          <h3>
            <Gauge size={13} aria-hidden /> This PC, measured now
          </h3>
          {readError ? <p className="sy-bad">{readError}</p> : null}
          {!r && !readError ? <p className="faint">Reading…</p> : null}
          {r ? (
            <div className="sy-meters">
              <Meter icon={Cpu} label="CPU" value={r.cpu.percent} text={r.cpu.percent === null ? 'measuring…' : `${Math.round(r.cpu.percent)}%`} sub={`${r.cpu.cores} logical cores · ${r.cpu.model}`} series={cpuSeries} />
              <Meter icon={MemoryStick} label="Memory" value={r.memory.usedPercent} text={`${Math.round(r.memory.usedPercent)}%`} sub={`${fmtBytes(r.memory.totalBytes - r.memory.freeBytes)} of ${fmtBytes(r.memory.totalBytes)} in use`} series={memSeries} />
              {r.disk ? <Meter icon={HardDrive} label="Data drive" value={r.disk.usedPercent} text={`${Math.round(r.disk.usedPercent)}%`} sub={`${fmtBytes(r.disk.freeBytes)} free of ${fmtBytes(r.disk.totalBytes)} (${r.disk.path})`} /> : null}
              <div className="sy-proc">
                <Activity size={12} aria-hidden />
                <span>
                  Lattice Aspect: {fmtBytes(r.process.rssBytes)} of memory ({fmtBytes(r.process.heapUsedBytes)} for scripts), running for {fmtUptime(r.process.uptimeSec)}, program ID {r.process.pid}
                </span>
              </div>
              {r.unavailable.length ? (
                <div className="sy-na">
                  <h4>Not measured</h4>
                  <ul>
                    {r.unavailable.map((u) => (
                      <li key={u.metric}>
                        <b>{u.metric}</b>: {u.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <p className="faint tiny">Read {relTime(r.at)} · every {POLL_MS / 1000} s while this panel is shown</p>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}

/**
 * System › Heavy jobs (upgrade plan 1.1, 2026-11-10): who holds this PC's heavy-job lease, for how long, and who waits.
 * The lease lives outside the app (scripts/job-lease.mjs, ~/.agentic-os/leases), so jobs started in any terminal show
 * here. Shown only: nothing in this section releases or cancels a lease. Read every few seconds while the panel is shown.
 */
export function LeasesSection({ visible }: { visible: boolean }) {
  const [report, setReport] = useState<LeaseReport>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!visible) return;
    let live = true;
    const read = () => {
      if (document.visibilityState !== 'visible') return;
      void wsApi
        .leases()
        .then((r) => live && (setReport(r), setError(undefined)))
        .catch((err) => live && setError((err as Error).message));
    };
    read();
    const t = window.setInterval(read, LEASE_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [visible]);
  return <LeasesView report={report} error={error} now={Date.now()} />;
}

const since = (iso: string | null, now: number): string => (iso ? fmtUptime(Math.max(0, now - Date.parse(iso)) / 1000) : 'an unknown time');
const who = (x: { class: string; label: string; pid: number | null }): string => `PID ${x.pid ?? 'unknown'} (${[x.class, x.label].filter(Boolean).join(', ')})`;

/** The section as drawn from a report (tests render it directly). */
export function LeasesView({ report, error, now }: { report?: LeaseReport; error?: string; now: number }) {
  const takeovers = report?.available ? report.recent.filter((e) => e.event === 'recovered' && now - Date.parse(e.at) < 86_400_000).slice(-3) : [];
  return (
    <section className="sy-sec sy-leases" aria-label="Heavy jobs">
      <h3>
        <Hourglass size={13} aria-hidden /> Heavy jobs on this PC
      </h3>
      {error ? <p className="sy-bad" role="alert">{error}</p> : null}
      {!report && !error ? <p className="faint">Reading…</p> : null}
      {report && !report.available ? <p className="faint">{report.reason}</p> : null}
      {report?.available ? (
        <>
          {report.hold ? (
            <p className={report.hold.state === 'in force' ? 'sy-warn' : 'faint'} role="status">
              {report.hold.state === 'in force'
                ? `Lattice Aspect is paused (${report.hold.level || 'hold'}, set by ${report.hold.by || 'its owner'}${report.hold.since ? `, ${since(report.hold.since, now)} ago` : ''}). Waiting jobs won’t start until the pause ends. Jobs already running carry on.`
                : `An earlier pause of Lattice Aspect wasn’t cleared (${report.hold.note ?? 'its service is gone'}). The next heavy job to start clears it.`}
            </p>
          ) : null}
          {report.leases.length ? (
            <ul className="pf-crew" aria-label="Running now">
              {report.leases.map((l) => (
                <li key={l.id} className="pf-member">
                  <div className="pf-member-head">
                    <b>{l.label || l.command || `PID ${l.pid ?? 'unknown'}`}</b>
                    <span className="grow" />
                    <span className={l.state === 'held' ? undefined : 'sy-warn'}>{l.state === 'held' ? `${l.class}, for ${since(l.began, now)}` : l.state === 'gone' ? `${l.class}, its process has ended` : `${l.class}, not responding`}</span>
                  </div>
                  <dl className="sy-dl">
                    <dt>Program</dt>
                    <dd>{l.pid === null ? 'unknown' : `PID ${l.pid}`}{l.limitMs ? ` · time limit ${fmtUptime(l.limitMs / 1000)}` : ''}</dd>
                    <dt>Command</dt>
                    <dd className="sy-path" title={l.command}>{l.command || 'not given'}</dd>
                    <dt>Folder</dt>
                    <dd className="sy-path" title={l.cwd}>{l.cwd || 'not given'}</dd>
                    <dt>Began</dt>
                    <dd title={l.began ? new Date(l.began).toLocaleString() : undefined}>{l.began ? `${since(l.began, now)} ago` : 'unknown'}</dd>
                    {l.note ? (
                      <>
                        <dt>Note</dt>
                        <dd className="sy-warn">{l.note}{l.state === 'gone' ? '. The next heavy job to start clears it.' : l.state === 'silent' ? '. It is cleared if it stays quiet.' : ''}</dd>
                      </>
                    ) : null}
                    {l.tookOver?.length ? (
                      <>
                        <dt>Cleared</dt>
                        <dd title="Places that no running job was using, which this job cleared before it started">{l.tookOver.map((t) => `${who(t)}: ${t.reason}`).join('; ')}</dd>
                      </>
                    ) : null}
                  </dl>
                </li>
              ))}
            </ul>
          ) : (
            <p className="faint">No heavy job is running.</p>
          )}
          {report.waiters.length ? (
            <>
              <p className="faint tiny">Waiting, next to run first</p>
              <ol className="pf-crew" aria-label="Waiting to run">
                {report.waiters.map((w) => (
                  <li key={w.id} className="pf-member">
                    <div className="pf-member-head">
                      <b>{w.position}. {w.label || w.command || `PID ${w.pid ?? 'unknown'}`}</b>
                      <span className="grow" />
                      <span>{w.class}, waiting {since(w.since, now)}</span>
                    </div>
                    <p className="faint tiny sy-path" title={`${w.command} in ${w.cwd}`}>PID {w.pid ?? 'unknown'} · {w.command} · {w.cwd}</p>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
          {takeovers.map((e) => (
            <p key={`${e.at}${e.id ?? ''}`} className="faint tiny">
              Cleared {relTime(e.at)}: {who({ class: e.class ?? '', label: e.label ?? '', pid: e.pid ?? null })} held a place no running job was using ({e.reason ?? 'no reason recorded'}).
            </p>
          ))}
          <p className="faint tiny">
            {report.classes.map((c) => `${c.name}: ${c.held} of ${c.limit}`).join(' · ')}. Heavy commands such as full test runs and installs take turns on this PC, whichever agent or terminal starts them. Each job gives up its place when it ends. This list only shows them. Read {relTime(report.at)}.
          </p>
        </>
      ) : null}
    </section>
  );
}

/**
 * System › Runtimes (wave 5 P3, 2026-11-05; the refusal for Nebula has pointed here since 2026-10-25): each managed
 * runtime, what was found on this PC, what its adapter checks (since 2026-11-11 in place of a pinned release, for every
 * runtime whose adapter no longer compares versions), the newest release seen running here and the latest turn the runtime
 * itself confirmed here. Since upgrade plan 3.2 (2026-11-10) each row also says whether the tool is signed in, as the tool itself answered
 * (unknown, with the reason, where it has no safe way to ask), read when the section opens and on Check again, never on a
 * timer. Its actions: Check again, Nebula's rules button (the same one New agent shows beside the reason), and for a tool
 * that is not signed in its own sign-in command to copy and run in a terminal. Nothing here signs in or starts a turn.
 */
export function RuntimesSection({ visible }: { visible: boolean }) {
  const { report, error, reload } = useRuntimes(visible);
  const { detection, error: detectionError, checking, checkAgain } = useRuntimeDetection(visible, () => useApp.getState().toast('Checked installed tools and sign-in status.'));
  const updates = useAgentUpdates(visible);
  return <RuntimesView report={report} error={error} reload={reload} detection={detection} detectionError={detectionError} checking={checking} checkAgain={() => { checkAgain(); void checkAgentUpdates(); }} openTerminal={openTerminal} updates={updates} />;
}

/** A new Terminal panel (a layout action: the shell starts only when the person presses Start in it). Loaded when used:
 * the dock imports the panel registry, which imports this panel. */
const openTerminal = () => void import('../workspaces/dock').then((m) => m.dock.open('terminal', {}, { another: true }));

const SIGNED_IN_TEXT: Record<SignedIn, string> = { yes: 'signed in', no: 'not signed in', unknown: 'unknown', 'not-needed': 'not needed' };
const SIGNED_IN_CLASS: Record<SignedIn, string | undefined> = { yes: 'sy-ok', no: 'sy-warn', unknown: undefined, 'not-needed': undefined };

/** The section as drawn from a report and a detection (tests render it directly). */
export function RuntimesView({ report, error, reload, detection, detectionError, checking, checkAgain, openTerminal: open, updates }: { updates?: AgentUpdateReport; report?: RuntimesReport; error?: string; reload: () => void; detection?: RuntimeDetectionReport; detectionError?: string; checking?: boolean; checkAgain?: () => void; openTerminal?: () => void }) {
  const rules = report?.nebulaRules;
  const found = (key: string) => detection?.runtimes.find((d) => d.key === key);
  return (
    <section className="sy-sec sy-runtimes" aria-label="AI tools">
      <h3>
        <Boxes size={13} aria-hidden /> AI tools
      </h3>
      {error ? <p className="sy-bad" role="alert">{error}</p> : null}
      {detectionError ? <p className="sy-bad" role="alert">Sign-in check: {detectionError}</p> : null}
      {!report && !error ? <p className="faint">Checking…</p> : null}
      {report ? (
        <ul className="pf-crew">
          {report.runtimes.filter((r) => !r.localRuntime || moduleOn('local-models')).map((r) => {
            const d = found(r.key), newest = updates?.programs.find((p) => p.key === r.key);
            // the update check reads the version again as soon as the program changes; the scan is kept five minutes
            const installed = d ? d.installed : r.found, scanned = d ? d.version : r.version, version = newest?.installed && !scanned?.includes(newest.installed) ? newest.installed : scanned;
            return (
              <li key={r.key} className="pf-member">
                <div className="pf-member-head">
                  <b>{runtimeName(r)}</b>
                  <span className="grow" />
                  <span className={r.problem ? 'sy-bad' : installed ? 'sy-ok' : 'sy-warn'}>{r.problem ? (installed ? 'unusable' : 'not found') : installed ? (version ?? 'found') : 'not found'}</span>
                </div>
                <dl className="sy-dl">
                  {newest ? <ToolUpdate program={newest} /> : null}
                  {r.checks ? (
                    <>
                      <dt>Checks</dt>
                      <dd>{r.checks}</dd>
                    </>
                  ) : null}
                  {r.seen?.length ? <SeenRelease seen={r.seen} source={r.key === 'codex' ? 'schema' : 'help'} /> : null}
                  {d?.version && d.versionAccepted === false ? (
                    <>
                      <dt>Version</dt>
                      <dd className="sy-warn" title={`This app works with: ${d.accepts}`}>{d.versionNewer ? 'newer than this app supports' : 'a version this app doesn’t work with'}</dd>
                    </>
                  ) : null}
                  {d ? (
                    <>
                      <dt>Signed in</dt>
                      <dd className={SIGNED_IN_CLASS[d.signedIn]} title={d.probe ? `Asked with: ${d.probe} (${relTime(d.checkedAt)})` : undefined}>
                        {`${SIGNED_IN_TEXT[d.signedIn]}${d.method ? ` (${d.method})` : ''}`}
                      </dd>
                    </>
                  ) : null}
                  <dt>Last reply</dt>
                  <dd title={r.realTurn ? new Date(r.realTurn.at).toLocaleString() : 'None yet. No agent here has had a reply from this tool. Replies from deleted agents are not kept.'}>{r.realTurn ? `${relTime(r.realTurn.at)} · ${r.realTurn.agents} agent${r.realTurn.agents === 1 ? '' : 's'}` : 'none yet'}</dd>
                  {r.key === 'antigravity' && rules ? (
                    <>
                      <dt>Rules</dt>
                      <dd className={rules.ok ? 'sy-ok' : 'sy-warn'}>{rules.ok ? 'in place' : rules.missing.length ? `missing: ${rules.missing.join(', ')}` : rules.problems.join(' ')}</dd>
                    </>
                  ) : null}
                </dl>
                {d && d.signedIn !== 'yes' && d.signedIn !== 'not-needed' ? <p className="faint tiny">{d.reason}</p> : null}
                {d?.signedIn === 'no' && d.signInCommand ? <SignIn command={d.signInCommand} openTerminal={open} /> : null}
                {d?.signedIn === 'unknown' && d.installed && d.signInCommand ? <p className="faint tiny">If it isn’t signed in, run <code>{d.signInCommand}</code> in a terminal. The tool walks you through signing in.</p> : null}
                {r.problem ? <p className="sy-bad tiny" role="alert">{r.problem}</p> : r.note ? <p className="faint tiny">{r.note}</p> : null}
                {r.key === 'antigravity' && rules && !rules.ok && rules.missing.length ? <NebulaRules file={rules.file} onDone={reload} /> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {report ? <p className="faint tiny">{`Checked ${relTime(report.checkedAt)}. Last reply is the newest reply the tool confirmed for one of your agents here.${detection ? ` Sign-in checked ${relTime(detection.checkedAt)} and kept for five minutes. Signed in means the tool says it has a sign-in. Its provider may still turn it down.` : ''}`}</p> : null}
      {checkAgain ? (
        <div className="tl-row">
          <button className="btn sm ghost" onClick={checkAgain} disabled={checking} title="Look for each tool again, read its version and check whether it’s signed in">
            {checking ? 'Checking…' : 'Check again'}
          </button>
        </div>
      ) : null}
    </section>
  );
}

/**
 * The newest release seen running here (data/runtime-versions.json, 2026-11-11): its first turn, and how its checks went,
 * three ways and in that order (review of 2026-11-11): what its help (or Codex's schema) lacks, then what could not be
 * checked, and only then "checks passed". A turn refused on it, and a turn that could not drive it and ran on the bundled
 * Claude build, are said too. The others seen are in the title. Information only: nothing here is a choice to make.
 */
function SeenRelease({ seen, source }: { seen: RuntimeVersionSeen[]; source: 'help' | 'schema' }) {
  const v = seen[0]!, c = v.checks;
  const how = !c ? '' : c.result === 'missing' ? ` · its ${source} lacks ${c.missing?.join(', ') ?? 'an option'}` : c.result === 'unchecked' ? ` · options not checked against its ${source}${c.unread?.length ? ` (${c.unread.join('; ')})` : ''}` : ' · checks passed';
  const refused = v.refused && v.refused.at > (v.lastTurnAt ?? '') ? ` · ${v.refused.turns} message${v.refused.turns === 1 ? '' : 's'} refused, last ${relTime(v.refused.at)}` : '';
  const fell = v.fallback ? ` · couldn’t be used ${relTime(v.fallback.at)}, so the built-in ${v.fallback.ranOn} ran instead` : '';
  const others = seen.slice(1).map((x) => `${x.version} (${x.turns} repl${x.turns === 1 ? 'y' : 'ies'}, last ${new Date(x.lastSeen).toLocaleDateString()})`);
  const title = `${v.binary}${v.refused ? `\nRefused: ${v.refused.reason}` : ''}${v.fallback ? `\nCouldn’t be used: ${v.fallback.reason}` : ''}${others.length ? `\nEarlier: ${others.join('; ')}` : ''}`;
  return (
    <>
      <dt>Seen</dt>
      <dd className={c?.result === 'missing' || c?.result === 'unchecked' || refused || fell ? 'sy-warn' : undefined} title={title}>
        {`${v.version} · ${v.firstTurnAt ? `first reply ${relTime(v.firstTurnAt)}, ${v.turns} repl${v.turns === 1 ? 'y' : 'ies'}` : 'no reply yet'}${how}${refused}${fell}`}
      </dd>
    </>
  );
}

/**
 * Sign in for a tool that said it is not signed in: its own command, to run in a terminal. The Terminal panel cannot be
 * given text without running it, so the command is copied for the person to paste and run; Agentic OS runs nothing.
 */
function SignIn({ command, openTerminal: open }: { command: string; openTerminal?: () => void }) {
  const [copied, setCopied] = useState<boolean>();
  const copy = () => {
    if (!navigator.clipboard) return setCopied(false);
    void navigator.clipboard.writeText(command).then(() => setCopied(true), () => setCopied(false));
  };
  return (
    <div className="sy-signin">
      <p className="tiny">
        Sign in: <code>{command}</code>
      </p>
      <div className="tl-row">
        <button className="btn sm" onClick={copy} title={`Copy ${command}`}>
          {copied ? 'Copied' : 'Copy command'}
        </button>
        {open ? (
          <button className="btn sm ghost" onClick={open} title="Open a Terminal panel. Its shell starts when you click Start.">
            Open a terminal
          </button>
        ) : null}
      </div>
      <p className="faint tiny">{`${copied === false ? 'The clipboard isn’t available here, so type the command yourself. ' : ''}Lattice Aspect can’t type into its terminal without running what it types. Paste the command there, or in any terminal, and press Enter. The tool walks you through signing in, usually in your browser.`}</p>
    </div>
  );
}

const runtimeName = (r: RuntimeRow): string => (r.localRuntime ? `Local · ${LOCAL_RUNTIME_LABEL[r.localRuntime]}` : runtimeChoice(r.provider));

function Meter({ icon: Icon, label, value, text, sub, series }: { icon: typeof Cpu; label: string; value: number | null; text: string; sub: string; series?: Array<number | null> }) {
  const pct = value === null ? 0 : Math.max(0, Math.min(100, value));
  return (
    <div className={`sy-meter${pct >= 90 ? ' hot' : pct >= 75 ? ' warm' : ''}`}>
      <div className="sy-meter-head">
        <Icon size={13} aria-hidden />
        <span>{label}</span>
        <b>{text}</b>
      </div>
      <div className="sy-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value === null ? undefined : Math.round(pct)}>
        <i style={{ width: `${pct}%` }} />
      </div>
      {series && series.length > 2 ? <Spark series={series} /> : null}
      <p className="sy-sub">{sub}</p>
    </div>
  );
}

function Spark({ series }: { series: Array<number | null> }) {
  const ref = useRef<SVGSVGElement>(null);
  const pts = series.map((v, i) => (v === null ? null : `${(i / (KEEP - 1)) * 100},${30 - (Math.max(0, Math.min(100, v)) / 100) * 28}`)).filter(Boolean);
  return (
    <svg ref={ref} className="sy-spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden>
      <polyline points={pts.join(' ')} />
    </svg>
  );
}

function fmtUptime(s: number): string {
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${(s / 3600).toFixed(1)} h`;
  return `${Math.round(s / 86400)} days`;
}
