import { useState } from 'react';
import { CalendarRange } from 'lucide-react';
import { TOKEN_RANGES, type TokenRange, type TokenUsageReport } from '@shared/usage-tokens';
import { ProviderMark } from '../agents/AgentsView';
import { activityView, NOT_REPORTED, TURNS_NOTE, tokenText } from './usage-activity-view';

/** The tracker projects its selected observations and period into the established runtime breakdown.
 * Selecting a stacked bar follows the same day as the calendar. This component has no reader of its own. */
export function ActivitySection({ report, error, range, onRange, now, selection, onDay, supplemental }: {
  report?: TokenUsageReport; error?: string; range: TokenRange; onRange?: (r: TokenRange) => void; now: number;
  supplemental?: Set<string>;
  selection?: { label: string; report: TokenUsageReport; day: string }; onDay?: (day: string) => void;
}) {
  const [period, setPeriod] = useState(false);
  const focused = selection && !period ? selection : undefined;
  const v = focused ? activityView(focused.report, 7, new Date(focused.day + 'T12:00:00').getTime()) : activityView(report, range, now);
  const dense = range > 30;
  return (
    <section className="up-activity" aria-label={selection ? 'Runtime breakdown' : 'Activity'}>
      <header className="up-act-head">
        <div className="up-title">
          <h3>{selection ? 'Runtime breakdown' : 'Activity'}</h3>
          <p>{focused ? focused.label : 'Daily totals for each AI tool in this period.'} Read fresh includes cache writes.</p>
        </div>
        <div className="up-range" role="radiogroup" aria-label="Range">
          {selection && <button type="button" role="radio" aria-checked={!!focused} className={'up-range-key' + (focused ? ' on' : '')} onClick={() => setPeriod(false)}>Selection</button>}
          {TOKEN_RANGES.map((r) => (
            <button key={r} role="radio" aria-checked={!focused && r === range} className={`up-range-key${!focused && r === range ? ' on' : ''}`} onClick={() => { setPeriod(true); onRange?.(r); }} disabled={!onRange}>
              {r} days
            </button>
          ))}
        </div>
      </header>
      {error && !report ? <p className="up-banner bad" role="alert">Token activity could not be read: {error}</p> : null}
      {!report && !error ? <p className="up-empty">Reading…</p> : null}
      {report ? (
        <>
          {!selection && v.notes.map((note) => (
            <p key={note} className="up-since">
              <CalendarRange size={13} aria-hidden /> {note}
            </p>
          ))}
          {!focused && <div className="up-chart-card">
            {v.empty || !v.max ? (
              <p className="up-chart-empty">{v.empty ? `Nothing counted in the last ${range} days.` : `${v.rows.reduce((n, r) => n + r.turns, 0)} turns counted in the last ${range} days, none with a token figure.`}</p>
            ) : (
              <>
                <ul className="up-legend" role="list" aria-label="Runtimes in the chart">
                  {v.legend.map((r) => (
                    <li key={r}>
                      <i className={`up-swatch rt-${r}`} aria-hidden /> {v.rows.find((x) => x.runtime === r)?.name}
                    </li>
                  ))}
                  <li className="up-legend-max">Tallest day {tokenText(v.max)}</li>
                </ul>
                <div className={`up-chart${dense ? ' dense' : ''}`} role="group" aria-label={`Tokens a day over the last ${range} days; the tallest day ${tokenText(v.max)}`}>
                  {v.days.map((d, i) => (
                    <button key={d.day} type="button" className="up-col" title={d.sentence} aria-label={d.sentence} onClick={() => { onDay?.(d.day); setPeriod(false); }}>
                      <div className="up-stack">
                        {d.segments.map((s) => (
                          <i key={s.runtime} className={`rt-${s.runtime}`} style={{ height: `${(s.tokens / v.max) * 100}%` }} />
                        ))}
                      </div>
                      {/* a date under the first and last bars and, between, every week (every day on a short range) */}
                      <span className="up-col-day">{dateUnder(i, v.days.length, range) ? d.label : ''}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>}
          <div className="up-table-wrap">
            <table className="up-table ui-table">
              <thead>
                <tr>
                  <th scope="col">Runtime</th>
                  <th scope="col" title={TURNS_NOTE}>Turns</th>
                  <th scope="col">Read fresh</th>
                  <th scope="col">Read from cache</th>
                  <th scope="col">Written</th>
                  <th scope="col">Total</th>
                </tr>
              </thead>
              <tbody>
                {v.rows.map((r) => (
                  <tr key={r.runtime} className={r.empty ? 'none' : undefined} title={r.exact}>
                    <th scope="row">
                      <span className="up-rt">
                        <ProviderMark p={r.runtime} size={11} />
                        <span>
                          <b>{r.name}</b>
                          <em className={`up-source ${r.source}`}>{supplemental?.has(r.runtime) ? 'Includes tokens from outside Lattice Aspect. Turns count only what ran here.' : r.sourceNote}</em>
                          {r.unseenNote ? <em className="up-unseen" title="No real reply has confirmed these figures yet. Until one does, the app reads them the way it expects this tool to report them.">{r.unseenNote}</em> : null}
                        </span>
                      </span>
                    </th>
                    <td>{r.turns ? r.turns.toLocaleString('en-US') : '–'}</td>
                    {r.empty ? (
                      <td colSpan={4} className="up-td-empty">{r.empty}</td>
                    ) : (
                      <>
                        <Cell v={r.fresh} />
                        <Cell v={r.cached} />
                        <Cell v={r.written} />
                        <Cell v={r.total} strong />
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="up-cost">{TURNS_NOTE}</p>
          {v.rows.filter((r) => r.cost).map((r) => (
            <p key={r.runtime} className="up-cost">{r.name}: {r.cost}, not a price Lattice Aspect works out.</p>
          ))}
        </>
      ) : null}
    </section>
  );
}

/** A date under the first and last bars and every week back from the last, none within three bars of the first (so two
 * dates never run together); every day on the 7-day range. */
export function dateUnder(i: number, count: number, range: number): boolean {
  if (range <= 7) return true;
  const last = count - 1;
  return i === 0 || i === last || ((last - i) % 7 === 0 && i >= 4);
}

function Cell({ v, strong }: { v?: string; strong?: boolean }) {
  const missing = v === undefined || v === NOT_REPORTED;
  return <td className={missing ? 'up-td-missing' : strong ? 'up-td-strong' : undefined}>{v ?? '–'}</td>;
}
