import { useEffect, useRef, type ReactNode, type Ref } from 'react';
import { CalendarClock, TriangleAlert } from 'lucide-react';
import type { CrewUsageReport } from '@shared/platform';
import { ReadingsOff } from './ReadingsOff';
import { onUsageFocus, takeUsageFocus, useCrewUsage, USAGE_POLL_MS } from './hooks';
import { agoText, localStamp, memberView, orderCrew, RESET_UNKNOWN, windowSentence, type MemberView, type WindowView } from './usage-view';
import './usage-local.css';

/**
 * Usage and limits by crew member (the owner, 2026-10-24: weekly usage remaining and each provider's weekly reset), for the
 * System panel: each member's weekly window as a meter of what is left with its reset, the 5-hour window when reported,
 * and where the reading came from. A member whose provider reports nothing says so and why. Agentic OS's own turn slots
 * and costs stay out: they are not an allowance. A failed read shows the error beside the last report, never zeros.
 */
export function CrewUsageSection({ visible }: { visible: boolean }) {
  const { data, error } = useCrewUsage(visible);
  const ref = useRef<HTMLElement>(null);

  // the status bar's readout opens this panel and asks for this section (it may be below the fold, or still loading)
  useEffect(() => {
    if (!visible) return;
    return onUsageFocus(() =>
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el || !takeUsageFocus()) return;
        el.scrollIntoView({ block: 'start', behavior: 'smooth' });
        el.focus({ preventScroll: true });
      }),
    );
  }, [visible]);

  return <CrewUsageView data={data} error={error} now={Date.now()} sectionRef={ref} extra={<ReadingsOff visible={visible} />} />;
}

/** The section itself, from a report (or its error) and the time now. extra: what closes it (the readings that are off
 * and how to switch each on, which the navigation only counts). */
export function CrewUsageView({ data, error, now, sectionRef, extra }: { data?: CrewUsageReport; error?: string; now: number; sectionRef?: Ref<HTMLElement>; extra?: ReactNode }) {
  const members = data ? orderCrew(data.crew).map((u) => memberView(u, data, now)) : [];
  return (
    <section ref={sectionRef} className="sy-sec pf-usage" aria-label="Usage and limits" tabIndex={-1}>
      <h3>
        <CalendarClock size={13} aria-hidden /> Usage and limits
      </h3>
      <p className="pf-scope">Figures from each provider for the account signed in on this PC. Lattice Aspect’s own reply limits and costs aren’t part of your plan and aren’t counted here.</p>
      {error && data ? (
        <p className="pf-warn" role="status">
          <TriangleAlert size={12} aria-hidden /> Couldn’t update just now ({error}). Showing figures from {agoText(data.checkedAt, now) ?? 'an unknown time'}.
        </p>
      ) : error ? (
        <p className="sy-bad" role="alert">
          <TriangleAlert size={12} aria-hidden /> Couldn’t read usage: {error}
        </p>
      ) : null}
      {!data && !error ? <p className="faint">Reading…</p> : null}
      {data && !members.length ? <p className="faint">No agent is connected yet.</p> : null}
      {members.length ? (
        <ul className="pf-crew">
          {members.map((m) => (
            <Member key={m.id} m={m} now={now} />
          ))}
        </ul>
      ) : null}
      {data ? (
        <p className="faint tiny">
          Updated {agoText(data.checkedAt, now) ?? 'at an unknown time'} · every {USAGE_POLL_MS === 60_000 ? 'minute' : fmtSpan(USAGE_POLL_MS)} while Lattice Aspect is open
          {Number.isFinite(data.staleAfterMs) && data.staleAfterMs > 0 ? ` · figures older than ${fmtSpan(data.staleAfterMs)} are out of date` : ''}
        </p>
      ) : null}
      {extra}
    </section>
  );
}

function Member({ m, now }: { m: MemberView; now: number }) {
  const seen = m.observedAt ? Date.parse(m.observedAt) : NaN;
  const title = [`Source: ${m.source}`, Number.isFinite(seen) ? `Observed ${localStamp(seen, now)}` : 'Never observed', m.scope ? `Scope: ${m.scope}` : undefined].filter(Boolean).join('\n');
  const hasDetails = !!(m.source || m.scope || m.others.length || m.notes.length);
  return (
    <li className={`pf-member s-${m.state}`}>
      <div className="pf-member-head">
        <b>{m.platform}</b>
        {m.platform !== m.name ? <span className="faint">{m.name}</span> : null}
        <span className="grow" />
        <span className={`pf-reading s-${m.state}`} title={title}>
          {m.stateText}
        </span>
      </div>
      {m.paying ? (
        <p className="pf-warn" role="status">
          <b>{m.paying.text}.</b> The {m.paying.limit} is used up{m.paying.amount ? `: ${m.paying.amount}` : ''}.
        </p>
      ) : null}
      {m.localText ? (
        // a local model has no allowance: its server's state under its own heading, never "Weekly usage" (wave 5 P2)
        <>
          <p className="pf-unknown pf-local">
            <b>{m.local?.kind === 'server' ? 'Local server' : 'Local runtime'}:</b> {m.localText}
            {m.localDetail ? ` · ${m.localDetail}` : ''}.
          </p>
          {m.warn ? (
            <p className="pf-local-warn" role="status">
              <TriangleAlert size={12} aria-hidden /> {m.warn}
            </p>
          ) : null}
        </>
      ) : m.weekly ? (
        <WindowMeter w={m.weekly} who={m.name} />
      ) : (
        <p className="pf-unknown">
          <b>Weekly usage: unknown.</b> {m.unknownReason}
        </p>
      )}
      {m.fiveHour ? <WindowMeter w={m.fiveHour} who={m.name} small /> : null}
      {hasDetails ? (
        <details className="pf-more">
          <summary>{m.state === 'unknown' ? 'What was checked' : 'Source and details'}</summary>
          <dl className="sy-dl">
            <dt>Source</dt>
            <dd>{m.source}</dd>
            <dt>Read</dt>
            <dd>{Number.isFinite(seen) ? `${localStamp(seen, now)} (${agoText(m.observedAt, now)})` : 'never'}</dd>
            {m.scope ? (
              <>
                <dt>Covers</dt>
                <dd>{m.scope}</dd>
              </>
            ) : null}
          </dl>
          {m.others.length ? (
            <ul className="pf-others" aria-label={`${m.name}'s other windows`}>
              {m.others.map((w, i) => (
                <li key={`${w.label}-${i}`}>
                  <b>{w.label}</b>: {windowSentence(w)}
                </li>
              ))}
            </ul>
          ) : null}
          {m.notes.length ? (
            <ul className="in-notes">
              {m.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          ) : null}
        </details>
      ) : null}
    </li>
  );
}

/** One window: what is left as a meter (only when the provider reported its use), when it starts over, how old it is. */
function WindowMeter({ w, who, small }: { w: WindowView; who: string; small?: boolean }) {
  const passed = w.note === RESET_UNKNOWN;
  const sub = [passed ? RESET_UNKNOWN : w.resetText, w.left === undefined && !passed ? w.note : undefined, w.usedText, w.left !== undefined ? w.status : undefined, w.stale ? (w.seenText ? `stale, read ${w.seenText}` : 'stale') : undefined].filter(Boolean).join(' · ');
  return (
    <div className={`sy-meter pf-window${small ? ' small' : ''}${w.tone ? ` ${w.tone}` : ''}${w.stale ? ' stale' : ''}`}>
      <div className="sy-meter-head">
        <span>{w.label}</span>
        <b>{w.leftText}</b>
      </div>
      {w.left !== undefined ? (
        <div className="sy-bar" role="meter" aria-label={`${who}, ${w.label.toLowerCase()}: what is left`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(w.left)} aria-valuetext={windowSentence(w)}>
          <i style={{ width: `${w.left}%` }} />
        </div>
      ) : null}
      {sub ? <p className="sy-sub">{sub}</p> : null}
    </div>
  );
}

function fmtSpan(ms: number): string {
  if (ms < 90 * 60_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 48 * 3_600_000) return `${Math.round(ms / 3_600_000)} h`;
  return `${Math.round(ms / 86_400_000)} days`;
}
