import type { KeyboardEvent, ReactNode } from 'react';
import type { IssueProjectCounts, IssueStatus, IssueTally } from '@shared/issues';
import { statusLabel } from './view';
import {
  compactLine, OPEN_MEANS, OPEN_ORDER, priorityCard, priorityRows, projectChips, segments, statusCard, statusRows, typeCard, typeRows,
  type CountKind, type CountRow,
} from './count-view';
import './issue-counts.css';

/**
 * The count cards (2026-11-20; the owner's pick, mock B, and mock C for All projects; docs/ISSUES-RELEASES.md "The count
 * cards"). Drawn from a tally the service worked out from its index. A row is a filter: a click (Enter or Space) sets it
 * on the list or board below and shows it set; a second click clears it. That is a view change only: no record changes and
 * nothing is sent. Each status is written in words beside its colour.
 */

export interface CountFilter { status?: string; type?: string; priority?: string }
const keyOf: Record<CountKind, keyof CountFilter> = { status: 'status', type: 'type', priority: 'priority' };
export const isOn = (f: CountFilter, kind: CountKind, value: string) => f[keyOf[kind]] === value;

/** A whole card that acts as one button (Enter or Space too); its content stays readable text, not a button's label. */
export function pressable(onPress: () => void) {
  return { role: 'button', tabIndex: 0, onClick: onPress, onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPress(); } } } as const;
}

function Rows({ rows, label, filter, onToggle }: { rows: CountRow[]; label: string; filter: CountFilter; onToggle: (kind: CountKind, value: string) => void }) {
  return (
    <ul className="ic-rows" aria-label={label}>
      {rows.map((r) => {
        const on = isOn(filter, r.kind, r.value);
        return (
          <li key={r.value}>
            <button
              type="button"
              className={`ic-row ${r.cls}${r.count ? '' : ' zero'}${on ? ' on' : ''}`}
              aria-pressed={on}
              onClick={() => onToggle(r.kind, r.value)}
              title={on ? `Showing only ${r.label}. Click again to show every one.` : `Show only ${r.label} in the list below (changes nothing else)`}
            >
              <span className="ic-name"><i className="ic-dot" aria-hidden />{r.label}</span>
              <span className="ic-bar" aria-hidden><i style={{ width: `${r.bar}%` }} /></span>
              <span className="ic-n">{r.count}</span>
              <span className="ic-p">{r.share}%</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Card({ kind, title, aside, figure, unit, sub, tint, children }: { kind: string; title: string; aside: string; figure: number; unit: string; sub: string; tint?: string; children: ReactNode }) {
  return (
    <section className={`ic-card k-${kind}${tint ? ` ${tint}` : ''}`} aria-label={title}>
      <div className="ic-top"><b>{title}</b><span>{aside}</span></div>
      <div className="ic-figure" title={kind === 'status' ? OPEN_MEANS : undefined}><b className={tint ? (figure ? 'tint' : 'none') : undefined}>{figure}</b><span>{unit}</span>{kind === 'status' ? <span className="sr-only">{OPEN_MEANS}</span> : null}</div>
      <p className="ic-sub">{sub}</p>
      {children}
    </section>
  );
}

export interface CountCardsProps {
  tally?: IssueTally;
  error?: string;
  filter: CountFilter;
  onToggle: (kind: CountKind, value: string) => void;
  /** Folded by the viewer (remembered; the panel's own control), or the panel is too narrow or short for the cards. */
  compact: boolean;
  now: number;
}

/** The three cards (by status, by type, by priority), or their one compact line. */
export function IssueCountCards({ tally, error, filter, onToggle, compact, now }: CountCardsProps) {
  if (!tally || !tally.total) {
    return (
      <div className="ic-counts" aria-label="Issue counts">
        <div className="ic-compact" role="status"><span className="ic-quiet">{!tally ? (error ? `The counts could not be read: ${error}` : 'Reading the counts…') : 'No issues yet'}</span></div>
      </div>
    );
  }
  if (compact) {
    return (
      <div className="ic-counts" aria-label="Issue counts">
        <div className="ic-compact" title={OPEN_MEANS}>
          {compactLine(tally).map((p, i) => {
            const zero = /^0 /.test(p.text);
            if (!p.filter) return i === 0 ? <b key={i}>{p.text}</b> : <span key={i} className={`${p.cls ?? ''}${zero ? ' zero' : ''}`}>{p.cls ? <i className="ic-dot" aria-hidden /> : null}{p.text}</span>;
            const f = p.filter, on = isOn(filter, f.kind, f.value);
            return (
              <button key={i} type="button" className={`${p.cls ?? ''}${zero ? ' zero' : ''}${on ? ' on' : ''}`} aria-pressed={on} onClick={() => onToggle(f.kind, f.value)} title={on ? 'Click again to show every one' : 'Show only these in the list below'}>
                <i className="ic-dot" aria-hidden />{p.text}
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  const s = statusCard(tally), t = typeCard(tally, now), p = priorityCard(tally);
  return (
    <div className="ic-counts" aria-label="Issue counts">
      <div className="ic-trio">
        <Card kind="status" title="By status" aside={s.aside} figure={s.figure} unit={s.unit} sub={s.sub}>
          <Rows rows={statusRows(tally)} label="Issues by status" filter={filter} onToggle={onToggle} />
        </Card>
        <Card kind="type" title="By type" aside={t.aside} figure={t.figure} unit={t.unit} sub={t.sub} tint="ic-t-bug">
          <Rows rows={typeRows(tally)} label="Open issues by type" filter={filter} onToggle={onToggle} />
        </Card>
        <Card kind="priority" title="By priority" aside={p.aside} figure={p.figure} unit={p.unit} sub={p.sub} tint="ic-p-high">
          <Rows rows={priorityRows(tally)} label="Open issues by priority" filter={filter} onToggle={onToggle} />
        </Card>
      </div>
    </div>
  );
}

/** A project's open statuses as one bar, a segment each, sized by its count. */
export function SegBar({ tally }: { tally: IssueTally }) {
  const segs = segments(tally);
  if (!segs.length) return <div className="ic-seg empty" aria-hidden><i /></div>;
  return <div className="ic-seg" aria-hidden>{segs.map((g) => <i key={g.status} className={g.cls} style={{ flex: g.count }} />)}</div>;
}

/** The legend under a project's bar: each open status with its count (zero ones dim), or only those with issues. */
export function Legend({ tally, onlyWithIssues }: { tally: IssueTally; onlyWithIssues?: boolean }) {
  const shown: readonly IssueStatus[] = onlyWithIssues ? OPEN_ORDER.filter((s) => tally.byStatus[s] > 0) : OPEN_ORDER;
  return (
    <ul className="ic-legend" aria-label="Open issues by status">
      {shown.map((s) => (
        <li key={s} className={`ic-s-${s}${tally.byStatus[s] ? '' : ' zero'}`}><i className="ic-dot" aria-hidden /><b>{tally.byStatus[s]}</b>{statusLabel(s)}</li>
      ))}
    </ul>
  );
}

/** One card per project with open issues (All projects, mock C); a click shows that project in this panel. */
export function ProjectCountCards({ projects, onPick }: { projects: IssueProjectCounts[]; onPick: (projectId: string) => void }) {
  return (
    <div className="ic-counts" aria-label="Open issues by project">
      <div className="ic-projs" data-n={Math.min(projects.length, 3)}>
        {projects.map((p) => (
          <div key={p.projectId} className="ic-card ic-proj" {...pressable(() => onPick(p.projectId))} title={`Show ${p.name}'s issues in this panel. ${OPEN_MEANS}`} aria-label={`${p.name}: ${p.open} open issues. Show its issues here`}>
            <div className="ic-top"><b>{p.name}</b><span className="ic-key">{p.prefix}</span></div>
            <div className="ic-figure"><b>{p.open}</b><span>open issues</span></div>
            <SegBar tally={p} />
            <Legend tally={p} />
            <ul className="ic-chips" aria-label="Open issues by type and priority">
              {projectChips(p).map((c) => <li key={c.word} className={`ic-chip ${c.cls}${c.count ? '' : ' zero'}`}><b>{c.count}</b>{c.word}</li>)}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}
