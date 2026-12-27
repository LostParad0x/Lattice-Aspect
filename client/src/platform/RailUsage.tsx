import { useEffect, useRef } from 'react';
import { Play, Square, TriangleAlert } from 'lucide-react';
import type { LocalServerState } from '@shared/local-runtimes';
import type { ConnectedUsageReport } from '@shared/platform';
import type { UsageHistoryReport } from '@shared/usage-pace';
import type { StoredSignInReport } from '@shared/usage-signin';
import { dock } from '../workspaces/dock';
import { useWorkspaces } from '../workspaces/store';
import { useLocalServerControl, useLocalServers } from '../agents/LocalServer';
import { connectedUsageQuery, crewUsageQuery, useConnectedUsage, useSignInUsage, useUsageHistory } from './hooks';
import { agoText, NOT_REPORTED, serverLine, usageRow, type UsageRow } from './usage-view';
import { paceLine, switchOnFor } from './usage-pace-view';
import { hasLimits } from './usage-page-view';
import { readingsOffLine } from './ReadingsOff';
import { SignInUsageLinesView } from './SignInUsage';
import './rail-local.css';

/**
 * Weekly usage in the navigation's Pinned section (the owner, 2026-10-31): what is left and when it resets, one row per connected runtime or agent, as
 * each provider reports it. A row with no figure says so and has no meter. A click opens the Usage panel (2026-11-19; it
 * opened System's Usage and limits before; opening a panel starts nothing). A failed read shows the error beside the last
 * report, never zeros.
 *
 * Only runtimes whose provider has rate limits to report get a row (hasLimits; the owner, 2026-11-19, then, of this block: "Still seeing the local models and Aura on the side bar").
 * An agent with no runtime of its own (ChatGPT) and a local model have none here. The Local servers block that sat below
 * (wave 5 P2, 2026-11-05) is no longer mounted in the navigation; RailLocalServers below is kept for the Local panel's
 * use and its tests.
 */
/** Whether the block has a reading to show (a runtime's figure): the beginner's view shows it only then (5.4). */
export function useUsageReadingOn(): boolean {
  const { data } = useConnectedUsage();
  if (!data) return false;
  const now = Date.now();
  return data.agents.filter(hasLimits).some((a) => usageRow(a, data, now).figure !== NOT_REPORTED);
}

export function RailUsage() {
  const { data, error } = useConnectedUsage();
  // each window's pace and how to switch on a reading that is off (upgrade plan 3.5)
  const { data: history } = useUsageHistory();
  // live usage through each tool's own sign-in: a reading that waits for its first ask or failed says so under the rows
  const { data: signIn } = useSignInUsage();
  const canOpen = useWorkspaces((s) => !!s.activeId);
  // the Usage panel (2026-11-19): every runtime's limits on one page, with how to switch on each reading that is off
  const open = () => void dock.open('usage');
  return <RailUsageView data={data} error={error} history={history} signIn={signIn} now={Date.now()} canOpen={canOpen} onOpen={open} />;
}

/** The block itself, from the three reports and the time now (the tests render it from fixtures). */
export function RailUsageView({ data, error, history, signIn, now, canOpen, onOpen: open }: { data?: ConnectedUsageReport; error?: string; history?: UsageHistoryReport; signIn?: StoredSignInReport; now: number; canOpen: boolean; onOpen: () => void }) {
  const weekly = data ? data.agents.filter(hasLimits).map((a) => {
    const row = usageRow(a, data, now);
    // a window standing in for a weekly one has a pace only from its own readings, never another window's; a limit that is
    // used up while credits pay has none left to give
    return { ...row, age: agoText(a.observedAt, now), pace: row.paying ? undefined : paceLine(history, a.id, a.weekly?.label ?? row.period, now, !!row.period), switchOn: switchOnFor(history, a.id) };
  }) : [];
  // Rows with no figure have no meter and no row of their own: each is one quiet line under the rows that have one, so
  // they do not crowd them (2026-11-03, daily-use audit), and each says in a few words why it has none (2026-11-12).
  const rows = weekly.filter((r) => r.figure !== NOT_REPORTED), silent = weekly.filter((r) => r.figure === NOT_REPORTED);
  // a provider whose live sign-in reading is on never counts as off: the service sends no switch-on line for it
  const offLine = readingsOffLine(weekly.filter((r) => r.switchOn).length);
  return (
    <>
      {/* "Usage", not "Weekly usage", since the rows show every pool a runtime reports: weekly, 5-hour, a billing period */}
      <div className="fr-usage" role="group" aria-label="Usage">
        <h4 className="fr-usage-title">Usage</h4>
        {!data && !error ? <p className="ide-nav-note">Reading…</p> : null}
        {!data && error ? <p className="ide-nav-note">Could not be read: {error}</p> : null}
        {data && !weekly.length ? <p className="ide-nav-note">Your usage shows here once one of your AI tools reports it.</p> : null}
        {rows.length ? (
          <ul className="fr-usage-rows" role="list">
            {rows.map((r) => (
              <li key={r.id}>
                <button className={`fr-usage-row${r.tone ? ` ${r.tone}` : ''}${r.stale ? ' stale' : ''}${r.left === undefined ? ' none' : ''}`} disabled={!canOpen} title={`${r.title}${canOpen ? '\nClick for the Usage panel.' : ''}`} aria-label={`${r.sentence}.${canOpen ? ' Opens the Usage panel.' : ''}`} onClick={open}>
                  <span className="fr-usage-head">
                    <b>{r.name}</b>
                    {/* a stale reading says how old it is in the row itself, not only in its tooltip; a window standing in
                        for a weekly one is named beside its figure (its age is then in the line under it) */}
                    <span>{r.period ? `${r.figure} · ${r.period}` : r.scope ? `${r.figure} · ${r.scope}` : r.stale && r.age ? `${r.figure} · ${r.age}` : r.figure}</span>
                  </span>
                  {r.left !== undefined ? (
                    <span className="fr-usage-bar" aria-hidden>
                      <i style={{ width: `${r.left}%` }} />
                    </span>
                  ) : null}
                  {/* every other pool the runtime reports, each with its own name, figure and meter: Claude's Fable limit
                      beside "all models", a 5-hour window, Cursor's auto and API usage, Antigravity's pools by model
                      (2026-11-12). Its reset is said under it only when it is another time than the row's. */}
                  {r.models?.map((m) => (
                    <span key={m.name} className={`fr-usage-model${m.tone ? ` ${m.tone}` : ''}`}>
                      <span className="fr-usage-sub">
                        <b>{m.name}</b>
                        <span>{m.figure}</span>
                      </span>
                      {m.left !== undefined ? (
                        <span className="fr-usage-bar" aria-hidden>
                          <i style={{ width: `${m.left}%` }} />
                        </span>
                      ) : null}
                      {m.reset ? <small>{m.reset}</small> : null}
                    </span>
                  ))}
                  {r.detail ? <small>{r.detail}</small> : null}
                  {r.pace ? <small className="fr-usage-pace">{r.pace}</small> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {/* one quiet line per runtime with no figure, saying which kind it is: a tool that reports nothing, a reading that
            failed, one not arrived (2026-11-12, the owner: one "5 not reported" line hid the difference). No meter, and the
            whole reason in its tooltip. */}
        {silent.length ? (
          <ul className="fr-usage-quiet" role="list" aria-label="No weekly figure">
            {silent.map((r) => (
              <li key={r.id} tabIndex={0} title={r.title} aria-label={`${r.name}: ${r.why ?? NOT_REPORTED}`}>
                <b>{r.name}</b>
                <span>{r.why ?? NOT_REPORTED}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {/* how to switch a reading on is in the Usage panel (and System, Usage and limits): the rail only says how many
            are off (2026-11-10: the instructions and their paste overran this block in the installed build) */}
        {offLine ? (
          <button className="ide-nav-note fr-usage-off" disabled={!canOpen} onClick={open} title="The Usage panel says how to switch each one on. Opening it starts nothing.">
            {offLine}
          </button>
        ) : null}
        <SignInUsageLinesView report={signIn} now={now} navigation />

        {error && data ? (
          <p className="fr-usage-warn" role="status">
            <TriangleAlert size={11} aria-hidden /> The latest read failed. Showing the report from {agoText(data.checkedAt, now) ?? 'an unknown time'}.
          </p>
        ) : null}
      </div>
    </>
  );
}

/**
 * The Local servers block: one line per endpoint from the same poll the conversation's block uses (every 10 s, every
 * 1.5 s while one starts or stops), shown only while the usage list has a Local row (Local set up or a Local agent
 * made). Until the first poll answers, the usage rows' own state stands in, without controls. Hermes, a local runtime
 * with no server here, closes the block with "no quota".
 */
export function RailLocalServers({ rows }: { rows: UsageRow[] }) {
  const servers = useLocalServers(rows.some((r) => r.local?.kind === 'server'));
  const others = rows.filter((r) => r.local?.kind !== 'server'), fallback = rows.filter((r) => r.local?.kind === 'server');
  // when a server's state changes, the usage lists (this rail's rows, System › Usage, the status bar) read again at once
  // instead of at their next minute, so every place says the same state
  const states = servers.list?.map((s) => `${s.id}:${s.state}:${s.context ?? ''}`).join(',');
  const seen = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (states === undefined) return;
    if (seen.current !== undefined && seen.current !== states) { crewUsageQuery.refresh(); connectedUsageQuery.refresh(); }
    seen.current = states;
  }, [states]);
  return (
    <div className="fr-usage fr-local" role="group" aria-label="Local servers">
      <h4 className="fr-usage-title">Local servers</h4>
      <ul className="fr-usage-rows" role="list">
        {servers.list
          ? servers.list.map((s) => <RailServer key={s.id} server={s} onChange={servers.set} />)
          : fallback.map((r) => (
              <li key={r.id} className="fr-local-row quiet" title={r.title}>
                <span className="fr-usage-head">
                  <i className="fr-local-dot" aria-hidden />
                  <b>{r.name}</b>
                </span>
                <small>
                  <span className="fr-local-word">{r.figure}</span>
                  {r.detail ? ` · ${r.detail}` : ''}
                </small>
              </li>
            ))}
        {others.map((r) => (
          <li key={r.id} className="fr-local-row quiet" title={r.title} tabIndex={0} aria-label={r.sentence}>
            <span className="fr-usage-head">
              <i className="fr-local-dot" aria-hidden />
              <b>{r.name}</b>
            </span>
            <small>
              <span className="fr-local-word">{r.figure}</span>
              {r.detail ? ` · ${r.detail}` : ''}
            </small>
          </li>
        ))}
      </ul>
      {servers.error && !servers.list ? <p className="ide-nav-note">Could not be read: {servers.error}</p> : null}
    </div>
  );
}

/** One endpoint: a dot for its state (green running, amber short or starting, red failed), its name, Start or Stop through
 * useLocalServerControl; under it the state word with the model and window or the reason; then the amber line. */
function RailServer({ server, onChange }: { server: LocalServerState; onChange: (s: LocalServerState) => void }) {
  const { busy, issue, start, stop } = useLocalServerControl(server, onChange);
  const v = serverLine(server);
  return (
    <li className={`fr-local-row ${v.tone}`} title={v.sentence}>
      <span className="fr-usage-head">
        <i className="fr-local-dot" aria-hidden />
        <b>{server.label}</b>
        {v.start ? (
          <button className="fr-local-act" disabled={busy} onClick={start} title={`${v.start === 'Start' ? 'Start' : 'Try again: start'} ${server.label} (runs its configured launcher)`} aria-label={`${v.start === 'Start' ? 'Start' : 'Try again: start'} ${server.label}`}>
            <Play size={11} aria-hidden />
          </button>
        ) : null}
        {v.stop ? (
          <button className="fr-local-act" disabled={busy} onClick={(e) => stop(e.currentTarget.ownerDocument)} title={`Stop ${server.label} (asks first)`} aria-label={`Stop ${server.label}`}>
            <Square size={10} aria-hidden />
          </button>
        ) : null}
      </span>
      {/* the state word under the name, so a long name keeps the line's width (the owner’s are "Strata · Flash Next" and "Qwen 27B · DFlash") */}
      <small>
        <span className="fr-local-word">{v.word}</span>
        {v.detail ? ` · ${v.detail}` : ''}
      </small>
      {v.warn ? (
        <p className="fr-usage-warn" role="status">
          <TriangleAlert size={11} aria-hidden /> {v.warn}
        </p>
      ) : null}
      {issue ? (
        <p className="fr-local-err" role="alert">
          {issue}
        </p>
      ) : null}
    </li>
  );
}
