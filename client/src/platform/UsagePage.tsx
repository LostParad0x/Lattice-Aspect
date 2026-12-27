import { CircleAlert,Clock3, Info, Power, RefreshCw, Settings2, TriangleAlert } from 'lucide-react';
import type { ConnectedUsageReport } from '@shared/platform';
import type { UsageHistoryReport } from '@shared/usage-pace';
import type { StoredSignInReport } from '@shared/usage-signin';
import { ProviderMark } from '../agents/AgentsView';
import { SwitchOn } from './SwitchOn';
import { agoText } from './usage-view';
import { usageCards, type CardNote, type Signal, type UsageCard } from './usage-page-view';
import './usage-page.css';

/**
 * The Usage panel (2026-11-19): every connected runtime's rate limits on one page, one glass card each, from the reports
 * the navigation already polls (usage-page-view.ts puts them into words). Refresh only reads those reports again: it starts
 * no agent, asks no provider out of turn and changes nothing. Opening Settings, offered where a reading is switched on
 * there, changes nothing either. Drawn from the reports and the time now, so the tests render it from fixtures.
 */
export function UsageView({ report, error, at, history, signIn, now, refreshing, onRefresh, onSettings, embedded }: {
  embedded?: boolean;
  report?: ConnectedUsageReport;
  error?: string;
  /** When this page last had the connected report back (the shared query's time). */
  at?: number;
  history?: UsageHistoryReport;
  signIn?: StoredSignInReport;
  now: number;
  refreshing?: boolean;
  onRefresh?: () => void;
  onSettings?: () => void;
}) {
  const cards = usageCards(report, history, signIn, now);
  const read = at ? agoText(new Date(at).toISOString(), now) : undefined;
  // the most columns the rows can take and stay level: one card alone, two and four as pairs, otherwise up to three (so
  // six runtimes are two rows of three); the panel's width may allow fewer (usage-page.css)
  const cap = cards.length <= 1 ? 1 : cards.length === 2 || cards.length === 4 ? 2 : 3;
  return (
    <div className="up-page" data-cap={cap}>
      <header className="up-head">
        <div className="up-title">
          {embedded ? <h3>Provider details</h3> : <h2>Usage</h2>}
          <p>Each AI tool’s limits from its provider, for the account signed in on this PC.</p>
        </div>
        <div className="up-read">
          <span role="status" aria-live="polite">{refreshing ? 'Reading…' : read ? `Read ${read}` : error ? 'Not read' : 'Reading…'}</span>
          {onRefresh ? (
            <button className="btn sm ghost up-refresh" onClick={onRefresh} disabled={refreshing} title="Read the usage figures again" aria-label="Refresh usage figures">
              <RefreshCw size={13} aria-hidden className={refreshing ? 'up-spin' : undefined} /> Refresh
            </button>
          ) : null}
        </div>
      </header>
      {error && report ? (
        <p className="up-banner" role="status">
          <TriangleAlert size={13} aria-hidden /> Couldn’t update just now ({error}). Showing figures from {agoText(report.checkedAt, now) ?? 'an unknown time'}.
        </p>
      ) : null}
      {error && !report ? (
        <p className="up-banner bad" role="alert">
          <CircleAlert size={13} aria-hidden /> Couldn’t read usage: {error}
        </p>
      ) : null}
      {!report && !error ? <p className="up-empty">Reading…</p> : null}
      {report && !cards.length ? <p className="up-empty">No AI tool with usage limits is connected yet. A tool gets a card here once Lattice Aspect finds it on this PC.</p> : null}
      {cards.length ? (
        <ul className="up-grid" role="list" aria-label="Usage by AI tool">
          {cards.map((c) => <Card key={c.id} c={c} onSettings={onSettings} />)}
        </ul>
      ) : null}
    </div>
  );
}

const NOTE_ICON = { quiet: Info, ok: Info, warn: Clock3, error: TriangleAlert } as const;

function Card({ c, onSettings }: { c: UsageCard; onSettings?: () => void }) {
  const figure = c.unit !== undefined;
  return (
    <li className={`up-card s-${c.state}${c.tone ? ` ${c.tone}` : ''}`} title={c.title}>
      <div className="up-card-top">
        <span className="up-who">
          {c.mark ? <ProviderMark p={c.mark} size={13} /> : <span className="up-mark-none" aria-hidden>{c.name.charAt(0)}</span>}
          <b>{c.name}</b>
        </span>
        {c.plan ? <span className="up-plan">{c.plan}</span> : null}
      </div>
      <div className={`up-figure${figure ? '' : ' words'}`}>
        {figure ? (
          <>
            <b>{c.headline}</b>
            <span>{c.unit}</span>
          </>
        ) : (
          <b>{c.state === 'off' ? <Power size={18} aria-hidden /> : null}{c.headline}</b>
        )}
      </div>
      {/* each part of the line stays whole ("in 2 d 4 h" never breaks inside), the parts wrap between them */}
      {c.sub ? <p className="up-sub">{c.sub.split(' · ').map((part, i) => <span key={i}>{i ? ' · ' : ''}<span className="up-keep">{part}</span></span>)}</p> : null}
      {c.local ? <LocalLine l={c.local} /> : null}
      {/* no figure: the explanation sits under the headline, and only the time stays at the foot */}
      {!figure && c.note ? <Note n={c.note} lead /> : null}
      {c.pace ? <p className={`up-pace ${c.pace.tone}`}>{c.pace.text}</p> : null}
      {c.windows.length ? (
        <ul className="up-rows" role="list" aria-label={`${c.name}’s windows`}>
          {c.windows.map((w) => (
            <li key={w.key} className={`up-row${w.tone ? ` ${w.tone}` : ''}${w.stale ? ' stale' : ''}`} title={w.sentence}>
              <span className="up-row-name">{w.name}</span>
              <span className="up-bar" role="meter" aria-label={`${c.name}, ${w.name}: what is left`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={w.left === undefined ? undefined : Math.floor(w.left)} aria-valuetext={w.sentence}>
                {w.left !== undefined ? <i style={{ width: `${w.left}%` }} /> : null}
              </span>
              <span className="up-row-fig">{w.figure}</span>
              <span className="up-row-when">{w.countdown ?? ''}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {/* what the provider's last answer held, in plain words: closed until it is opened (2026-11-24) */}
      {c.answer ? (
        <details className="up-answer">
          <summary>{c.answer.title}</summary>
          <p>{c.answer.about}</p>
          <ul>
            {c.answer.lines.map((line, i) => <li key={i}>{line}</li>)}
          </ul>
        </details>
      ) : null}
      {figure && c.note ? <Note n={c.note} /> : null}
      {c.switchOn && c.switchOn.text !== c.note?.text && c.switchOn.text !== c.note?.todo ? <SwitchOn name={c.note?.todo ? "Another way" : "How to switch on"} s={c.switchOn} /> : null}
      {c.settings && onSettings ? (
        <div className="up-actions">
          <button className="btn sm ghost" onClick={onSettings} title="Open Settings at Usage">
            <Settings2 size={12} aria-hidden /> Open Settings
          </button>
        </div>
      ) : null}
      {c.stamp ? (
        <p className="up-stamp">
          <Clock3 size={12} aria-hidden /> {c.stamp}
        </p>
      ) : null}
    </li>
  );
}

function Note({ n, lead }: { n: CardNote; lead?: boolean }) {
  const Icon = NOTE_ICON[n.tone];
  return (
    <div className={`up-note ${n.tone}${lead ? ' lead' : ''}`} role={n.tone === 'error' || n.tone === 'warn' ? 'status' : 'note'}>
      <Icon size={12} aria-hidden />
      <p>
        {n.text}
        {n.todo ? <span> {n.todo}</span> : null}
      </p>
    </div>
  );
}

function LocalLine({ l }: { l: NonNullable<UsageCard['local']> }) {
  const tone: Signal = l.tone;
  return (
    <>
      <p className={`up-local ${tone}`}>
        <i aria-hidden />
        <b>{l.word}</b>
        {l.detail ? <span> · {l.detail}</span> : null}
      </p>
      {l.warn ? (
        <p className="up-pace warn">
          <TriangleAlert size={12} aria-hidden /> {l.warn}
        </p>
      ) : null}
    </>
  );
}
