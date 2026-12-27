import { useId, useState, type ReactNode } from 'react';
import { ChevronRight, Folder, Layers, Waypoints } from 'lucide-react';
import { calendar, cacheRatio, type UsageAnalytics, type UsageFact } from '@shared/usage-analytics';
import { AgentPortrait } from '../components/AgentOrb';
import { dateLabel, exact, fmt, nameOf, partNames, parts, percent, series, totals, type Bucket, type Filter } from './usage-analysis';

export function Box({ title, side, children, className = '' }: { title: ReactNode; side?: ReactNode; children: ReactNode; className?: string }) {
  return <section className={'ua-box ' + className}>
    <header className="ua-between"><h3>{title}</h3>{side}</header>
    {children}
  </section>;
}
export function More({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return <button type="button" className="btn sm ghost ua-more" onClick={onClick}>{children}<ChevronRight size={13} /></button>;
}

export function Composition({ rows }: { rows: UsageFact[] }) {
  const t = totals(rows);
  return <div className="ua-composition">{parts.map((k, i) =>
    <div key={k} title={exact(t[k])}><small>{partNames[i]}</small><b>{fmt(t[k])}</b></div>)}</div>;
}

type Values = (number | undefined)[];
function points(values: Values, max: number, split: number[] = []) {
  const runs: string[][] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === undefined) continue;
    if (!i || values[i - 1] === undefined || split.includes(i)) runs.push([]);
    runs[runs.length - 1]!.push((i * 600 / Math.max(values.length - 1, 1)).toFixed(2) + ',' + (144 - v * 138 / max).toFixed(2));
  }
  return runs;
}

function Line({ values, max, split, fill }: { values: Values; max: number; split?: number[]; fill?: string }) {
  return <g className={fill ? 'ua-primary' : 'ua-previous'}>{points(values, max, split).map((run, i) => {
    const first = run[0]!.split(',')[0], last = run[run.length - 1]!.split(',')[0];
    return <g key={i}>
      {fill && run.length > 1 && <polygon points={first + ',144 ' + run.join(' ') + ' ' + last + ',144'} fill={'url(#' + fill + ')'} />}
      <polyline points={run.length > 1 ? run.join(' ') : run[0] + ' ' + (Number(first) + .1) + ',' + run[0]!.split(',')[1]} fill="none" stroke="currentColor" strokeWidth={run.length > 1 ? 2 : 5} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </g>;
  })}</g>;
}

/** One fixed plot box, no measured-size effects. Keyboard and pointer share the same pin and day/hour target. */
export function Plot({ values, labels, previous, choose, name, bars, split, pct, selected }: {
  values: Values; labels: string[]; previous?: Values; choose?: (index: number) => void; name: string;
  bars?: boolean; split?: number[]; pct?: boolean; selected?: number;
}) {
  const id = useId();
  const [pin, setPin] = useState<number>();
  const n = values.length, max = pct ? 100 : Math.max(1, ...values.map(v => v ?? 0), ...(previous ?? []).map(v => v ?? 0));
  const index = Math.min(n - 1, pin ?? selected ?? values.reduce<number>((best, v, i) => (v ?? -1) > (values[best] ?? -1) ? i : best, 0));
  const x = bars ? (index + .5) / n : index / Math.max(1, n - 1);
  const format = (v?: number) => v === undefined ? '—' : pct ? Number(v.toFixed(1)) + '%' : fmt(v);
  const desc = labels[index] + ' · ' + format(values[index]) + (previous ? ' / ' + format(previous[index]) : '');
  if (!n || (!values.some(v => v !== undefined) && !previous?.some(v => v !== undefined))) return <p className="up-empty">No readings in this selection.</p>;
  const move = (e: React.PointerEvent<HTMLButtonElement> | React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const position = (e.clientX - rect.left) / rect.width;
    return Math.min(n - 1, Math.max(0, bars ? Math.floor(position * n) : Math.round(position * (n - 1))));
  };
  const ticks = [...new Set([0, .25, .5, .75, 1].map(p => Math.round(p * (n - 1))))];
  return <div className="ua-plot">
    <div className="ua-y" aria-hidden>{[1, 2 / 3, 1 / 3, 0].map(m => <span key={m}>{format(Math.round(max * m))}</span>)}</div>
    <button type="button" className="ua-graph" aria-label={name + '. ' + desc + '. Use arrow keys to inspect' + (choose ? ' and Enter to open.' : '.')}
      onPointerMove={e => setPin(move(e))} onPointerLeave={() => setPin(undefined)}
      onKeyDown={e => {
        if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
          e.preventDefault();
          setPin(e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : Math.max(0, Math.min(n - 1, index + (e.key === 'ArrowLeft' ? -1 : 1))));
        }
      }} onClick={e => { const target = e.detail ? move(e) : index; setPin(target); choose?.(target); }}>
      <svg viewBox="0 0 600 150" preserveAspectRatio="none" aria-hidden>
        <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop stopColor="var(--accent)" stopOpacity=".3" /><stop offset="1" stopColor="var(--accent)" stopOpacity=".01" /></linearGradient></defs>
        {[6, 52, 98, 144].map(y => <line key={y} x1="0" y1={y} x2="600" y2={y} stroke="var(--line-2)" vectorEffect="non-scaling-stroke" />)}
        {previous && <Line values={previous} max={max} />}
        {bars ? values.map((v, i) => v === undefined ? null : <rect key={i} x={(i + .12) * 600 / n} y={144 - v / max * 138} width={.76 * 600 / n} height={v / max * 138} rx={3} fill="var(--accent)" opacity={index === i ? 1 : .62} />)
          : <Line values={values} max={max} fill={id} split={split} />}
        <line x1={600 * x} x2={600 * x} y1="0" y2="144" stroke="var(--accent)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
      </svg>
      {values[index] !== undefined && <span className="ua-pin" style={{ left: x * 100 + '%', top: (144 - values[index]! * 138 / max) / 1.5 + '%' }} />}
      <span className="ua-tip" style={{ left: x * 100 + '%', transform: 'translateX(-' + x * 100 + '%)' }}>{desc}</span>
    </button>
    <div className="ua-x" aria-hidden>{ticks.map(i => {
      const pos = i / Math.max(1, n - 1);
      return <span key={i} style={{ left: pos * 100 + '%', transform: 'translateX(-' + (i === 0 ? 0 : i === n - 1 ? 100 : 50) + '%)' }}>{labels[i]}</span>;
    })}</div>
  </div>;
}

export function Trend({ rows, dates, title, choose, data }: { rows: UsageFact[]; dates: string[]; title: string; choose: (day: string) => void; data: UsageAnalytics }) {
  const days = calendar(dates[dates.length - 1]!, dates.length * 2), prior = days.slice(0, dates.length);
  const values = series(rows, dates), previous = series(rows, prior);
  const current = rows.filter(f => f.day >= dates[0]! && f.day <= dates.at(-1)!);
  const sum = totals(current), before = totals(rows.filter(f => f.day < dates[0]! && f.day >= prior[0]!));
  const comparable = dates.length > 1 && !data.indexing && !data.incomplete && previous.every(n => n !== undefined) && values.every(n => n !== undefined);
  const change = comparable && before.total && sum.total !== undefined ? (sum.total - before.total) / before.total : undefined;
  return <Box title={title} side={<div className="ua-legend"><span>{dateLabel(dates[0]!)}{dates.length > 1 && ' – ' + dateLabel(dates.at(-1)!)}</span>{comparable && <span>Previous</span>}</div>}>
    <div className="ua-figure"><strong title={exact(sum.total)}>{fmt(sum.total)}</strong> tokens
      {change !== undefined && <span title={dateLabel(prior[0]!) + ' – ' + dateLabel(prior[prior.length - 1]!)}>{change > 0 ? '+' : ''}{percent(change)} vs previous</span>}
    </div>
    <Plot key={dates[0]} bars={dates.length === 1} name="Token activity by day" values={values} previous={comparable ? previous : undefined} labels={dates.map(dateLabel)} choose={i => choose(dates[i]!)} />
    <small>{comparable ? 'Previous period ' + dateLabel(prior[0]!) + ' – ' + dateLabel(prior[prior.length - 1]!) + '.' : 'No full earlier period to compare with.'} Select a day to see the work.</small>
    <Composition rows={current} />
  </Box>;
}

export function Breakdown({ items, data, open, title, compact, more }: {
  items: Bucket[]; data: UsageAnalytics; open: (f: Filter) => void; title: string; compact?: boolean; more?: ReactNode;
}) {
  const [limit, setLimit] = useState(30);
  const all = items.reduce((sum, b) => sum + (b.totals.total ?? 0), 0);
  return <Box title={title} side={more ?? <small>{items.length} {items.length === 1 ? 'entry' : 'entries'}</small>}>
    {!items.length && <p className="up-empty">No activity in this selection.</p>}
    {items.length > 0 && <div className="ua-list">
      {!compact && <div className="ua-cols ua-labels"><span>{title}</span><span>Tokens</span><span>Share</span><span>Cache hit</span><span>Fresh</span><span>Cache reads</span><span>Cache writes</span><span>Output</span></div>}
      {items.slice(0, compact ? 4 : limit).map(({ key, name, value, totals: t, rows }) => {
        const first = rows[0]!, share = all && t.total !== undefined ? t.total / all : undefined;
        const subtitle = [...new Set(rows.map(nameOf))].join(' · ');
        const Icon = key === 'project' ? Folder : key === 'model' ? Layers : Waypoints;
        return <button key={value} className={'ui-row ua-cols' + (compact ? ' ua-compact' : '')} type="button" onClick={() => open({ key, name, value })}
          title={name + ' · ' + exact(t.total) + ' tokens · ' + formatDetails(rows)}>
          <span className="ua-who">{key === 'agent' && value ? <AgentPortrait slot={data.participants[value]?.slot} size={23} /> : <Icon size={16} />}
            <span><b>{name}</b><small>{subtitle}{first.worker && rows.every(f => f.worker) ? ' · Subagent' : ''}</small></span>
          </span>
          <b>{fmt(t.total)}</b>
          <span>{percent(share)}<span className="up-bar"><i style={{ width: (share ?? 0) * 100 + '%' }} /></span></span>
          {!compact && <><span>{percent(cacheRatio(rows))}</span><span>{fmt(t.input)}</span><span>{fmt(t.cacheRead)}</span><span>{fmt(t.cacheWrite)}</span><span>{fmt(t.output)}</span></>}
          <ChevronRight size={14} />
        </button>;
      })}
      {!compact && limit < items.length && <More onClick={() => setLimit(v => v + 30)}>Show more</More>}
    </div>}
  </Box>;
}

function formatDetails(rows: UsageFact[]) {
  const t = totals(rows);
  return 'Fresh ' + exact(t.input) + ' · Cache reads ' + exact(t.cacheRead) + ' · Cache writes ' + exact(t.cacheWrite) + ' · Output ' + exact(t.output);
}
