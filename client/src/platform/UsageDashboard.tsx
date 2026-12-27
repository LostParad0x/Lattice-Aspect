import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight } from 'lucide-react';
import { cacheRatio, calendar, type UsageAnalytics, type UsageFact } from '@shared/usage-analytics';
import { activityCounts, clock, dateLabel, exact, fmt, group, hours, metrics, nameOf, percent, series, totals } from './usage-analysis';
import { byProvider, captions, dailyRows, fields, modelTitle, optionsFor, reportedCost, within, type BreakdownKey, type Selection } from './usage-dashboard';

type Props = {
  data: UsageAnalytics;
  allData: UsageAnalytics;
  rows: UsageFact[];
  days: string[];
  selection: Selection;
  select: (next: Selection) => void;
  choose: (day: string, hour?: number) => void;
  compact?: boolean;
};

const share = (n?: number, all?: number) => !all || n === undefined ? '—' : n && n / all < .001 ? '<0.1%' : percent(n / all);
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const swatch = (i: number) => 'var(--uv-series-' + (i % 8) + ')';
const dates = (days: string[]) => days.length === 1 ? days[0] : dateLabel(days[0]!) + ' – ' + dateLabel(days.at(-1)!);

function Signal({ label, n, text, tip }: { label: string; n?: number; text?: string; tip?: string }) {
  return <div title={tip ?? exact(n)}><small>{label}</small><b>{text ?? fmt(n)}</b></div>;
}

function Timeline({ days, rows, selection, choose, data }: Props) {
  const hourly = days.length === 1;
  const labels = hourly ? hours.map(clock) : days.map(dateLabel);
  const [cursor, pin] = useState<number>();
  const comparing = selection.model.length > 1;
  const { lines, total } = useMemo(() => {
    const samples = (facts: UsageFact[]) => hourly ? series(facts, hours, 'hour') : series(facts, days);
    const total = samples(rows);
    const lines = comparing ? group(rows, 'model', data).map(b => ({
      label: modelTitle(b), samples: samples(b.rows), index: modelIndex(selection, b.value, nameOf(b.rows[0]!)),
    })) : byProvider(rows).map(p => ({ label: p.name, samples: samples(p.rows), index: sourceIndex(p.name) }));
    return { lines, total };
  }, [days, rows, selection, comparing, data, hourly]);
  const max = Math.max(1, ...(comparing ? lines.flatMap(l => l.samples) : total).map(v => v ?? 0));
  const at = Math.min(cursor ?? total.reduce((last: number, v, i) => v === undefined ? last : i, -1), labels.length - 1);
  const x = (i: number) => (i + .5) / labels.length * 600;
  const y = (n: number) => 104 - n / max * 98;
  const slot = (e: React.PointerEvent | React.MouseEvent) => {
    const box = e.currentTarget.getBoundingClientRect();
    return Math.min(labels.length - 1, Math.max(0, Math.floor((e.clientX - box.left) / box.width * labels.length)));
  };
  const description = at < 0 ? 'No readings' : labels[at] + ' · ' + fmt(total[at]) + ' tokens';
  return <div className="uv-plot">
    <div className="ua-between"><b>{comparing ? 'Model comparison' : hourly ? 'Hourly usage' : 'Daily usage'}</b>
      <small aria-live="polite">{description}</small></div>
    {at < 0 ? <p>{hourly && rows.length ? 'No hourly detail for these readings.' : 'No readings in this selection.'}</p> :
      <button type="button" className="uv-canvas" aria-label={description + '. Use arrow keys to inspect, Enter to explore.'}
        onPointerMove={e => pin(slot(e))} onPointerLeave={() => pin(undefined)}
        onKeyDown={e => {
          if (['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
            e.preventDefault();
            pin(e.key === 'Home' ? 0 : e.key === 'End' ? labels.length - 1 : Math.max(0, Math.min(labels.length - 1, at + (e.key === 'ArrowLeft' ? -1 : 1))));
          }
        }} onClick={e => {
          const i = e.detail ? slot(e) : at;
          if (total[i] !== undefined) choose(hourly ? days[0]! : days[i]!, hourly ? i : undefined);
        }}>
        <svg viewBox="0 0 600 110" preserveAspectRatio="none" aria-hidden>
          {[6, 55, 104].map(v => <line key={v} x1={0} x2={600} y1={v} y2={v} stroke="var(--line-2)" />)}
          {comparing ? lines.map(l => <g key={l.index} stroke={swatch(l.index)}>
            {l.samples.map((v, i) => {
              if (v === undefined) return null;
              const last = l.samples[i - 1];
              return <g key={i}>
                {last !== undefined && <line x1={x(i - 1)} y1={y(last)} x2={x(i)} y2={y(v)} vectorEffect="non-scaling-stroke" strokeWidth={2} />}
                <circle cx={x(i)} cy={y(v)} r={at === i ? 3.5 : 1.7} fill={swatch(l.index)} />
              </g>;
            })}
          </g>) : total.map((n, i) => {
            if (n === undefined) return null;
            const width = Math.min(40, 480 / labels.length);
            let sum = 0;
            return <g key={i} opacity={cursor === undefined || at === i ? 1 : .5}>
              {lines.map(l => {
                const v = l.samples[i];
                if (!v) return null;
                sum += v;
                return <rect key={l.index} x={x(i) - width / 2} y={y(sum)} width={width} height={98 * v / max} rx={1} fill={swatch(l.index)} />;
              })}
              {n === 0 && <rect x={x(i) - width / 2} y={102} width={width} height={2} fill="var(--fg-2)" />}
            </g>;
          })}
          {cursor !== undefined && <line x1={x(at)} x2={x(at)} y1="0" y2="108" stroke="var(--fg-1)" strokeDasharray="3 3" />}
        </svg>
      </button>}
    <div className="ua-between"><small>{labels[0]}</small><small>{hourly ? data.zone : 'Peak ' + fmt(at < 0 ? undefined : Math.max(...total.map(v => v ?? 0)))}</small><small>{labels.at(-1)}</small></div>
    {comparing && <div className="uv-key">{lines.map(l => <small key={l.index}><i style={{ background: swatch(l.index) }} />{l.label} · {fmt(l.samples[at])}</small>)}</div>}
  </div>;
}

const order = ['Claude', 'Codex', 'Gemini', 'Grok', 'OpenCode', 'Strata', 'Hermes'];
function sourceIndex(label: string) {
  const i = order.findIndex(name => label.toLowerCase().includes(name.toLowerCase()));
  return i < 0 ? 7 : i;
}

// Keep the provider colour unless a second model needs its own line.
function modelIndex(selection: Selection, key: string, name: string) {
  if (selection.model.length < 2) return sourceIndex(name);
  const preferred = selection.model.map(m => m ? sourceIndex(m.split(' / ')[0]!) : 7);
  const used = new Set(preferred);
  const i = selection.model.indexOf(key);
  for (let j = 0; j <= i; j++) {
    let colour = preferred[j]!;
    if (preferred.indexOf(colour) !== j) {
      colour = 0;
      while (used.has(colour)) colour++;
      used.add(colour);
    }
    if (j === i) return colour;
  }
  return sourceIndex(name);
}

export function UsageDashboard(props: Props) {
  const { rows, data, selection, days, compact, select } = props;
  const summary = useMemo(() => totals(rows), [rows]);
  const counts = useMemo(() => activityCounts(rows), [rows]);
  const rolling = useMemo(() => {
    const dates = calendar(data.today, 30);
    return [dates[23]!, dates[0]!].map(start => totals(data.facts.filter(f => f.day >= start)).total);
  }, [data]);
  const cost = useMemo(() => reportedCost(rows, data.costs, days), [rows, data.costs, days]);
  const partialCost = useMemo(() => {
    if (cost === undefined) return false;
    const posted = new Set(data.costs.filter(c => within(c, days) && c.actionId).map(c => c.actionId));
    return rows.some(f => f.reportedCostUsd === undefined && f.total !== undefined && !posted.has(f.actionId));
  }, [cost, data.costs, days, rows]);
  const providers = useMemo(() => optionsFor(props.allData, days, selection, 'provider'), [props.allData, days, selection]);
  const denominator = providers.reduce((sum, p) => sum + (p.totals.total ?? 0), 0);
  const filtered = fields.some(key => key === 'model' ? selection.model.length > 0 : selection[key] !== undefined);
  const leaders = useMemo(() => group(rows, 'model', data).slice(0, 4), [rows, data]);
  const active = useMemo(() => new Set(rows.filter(f => f.total !== undefined).map(r => r.day)).size, [rows]);
  return <>
    <section className="uv-snapshot" aria-label="Usage dashboard">
      <div className="uv-highlights">
        <div className="uv-total"><small>Tokens · {dates(days)}</small>
          <strong title={exact(summary.total)}>{fmt(summary.total)}</strong>
          <small title="Only what the AI tools themselves reported. It may cover part of the selection.">{cost === undefined ? 'Cost unavailable' : money.format(cost) + ' reported' + (partialCost ? ' · partial' : '')}</small>
        </div>
        <div className="uv-stats">
          <Signal label="Fresh input" n={summary.input} /><Signal label="Output" n={summary.output} />
          <Signal label="Cache reads" n={summary.cacheRead} /><Signal label="Cache hit" text={percent(cacheRatio(rows))} tip="Cache reads as a share of all input, including cache writes" />
          {!compact && <><Signal label="Cache writes" n={summary.cacheWrite} /><Signal label="Reasoning" n={summary.reasoning} tip="Part of output, when reported" /></>}
        </div>
      </div>
      <Timeline {...props} />
      <div className="uv-leaders">
        <div className="ua-between"><b>Top models</b><small>{active} {active === 1 ? 'day' : 'days'} with data</small></div>
        {leaders.map(b => <button type="button" key={b.value} title={modelTitle(b) + ' · ' + exact(b.totals.total)}
          aria-pressed={selection.model.includes(b.value)} onClick={() => select({ ...selection, model: selection.model.length === 1 && selection.model[0] === b.value ? [] : [b.value] })}>
          <i style={{ background: swatch(modelIndex(selection, b.value, nameOf(b.rows[0]!))) }} />
          <span>{leaders.some(x => x !== b && x.name === b.name) ? modelTitle(b) : b.name}</span><b>{fmt(b.totals.total)}</b><small>{share(b.totals.total, summary.total)}</small></button>)}
        {!leaders.length && <p>{filtered ? 'No matching activity. Try clearing a filter.'
          : props.allData.facts.length ? 'No activity on these dates. Try a different date range.'
          : 'Usage appears here after your first conversation with an AI tool.'}</p>}
      </div>
      <div className="uv-sources" role="group" aria-label="Provider share across matching activity">
        <button type="button" aria-pressed={selection.provider === undefined} onClick={() => select({ ...selection, provider: undefined })}>
          All providers <b>{fmt(denominator || (summary.total === 0 ? 0 : undefined))}</b></button>
        {providers.map((p) => <button key={p.value} type="button" aria-pressed={selection.provider === p.value}
          title={p.name + ' · ' + exact(p.totals.total) + ' tokens · ' + new Set(p.rows.flatMap(f => f.model ? [f.model] : [])).size + ' known models'}
          onClick={() => select({ ...selection, provider: p.value === selection.provider ? undefined : p.value })}>
          <i style={{ background: swatch(sourceIndex(p.name)) }} />{p.name} <b>{share(p.totals.total, denominator)}</b></button>)}
      </div>
    </section>
    {!compact && <>
      <div className="uv-counts">
        <Signal label="7 days" n={rolling[0]} tip="Rolling 7 days with these filters" />
        <Signal label="30 days" n={rolling[1]} tip="Rolling 30 days with these filters" />
        <Signal label="Per day with data" n={active && summary.total !== undefined ? Math.round(summary.total / active) : undefined} />
        <Signal label="Conversations" n={counts.sessions} />
        <Signal label="Prompts" n={counts.prompts} tip="Prompts sent in Claude Code and Codex, without sub-agents" />
        <Signal label="Replies counted" n={counts.responses} tip="Replies in saved conversations that reported their tokens. These can include sub-agents." />
        <Signal label="Turns, other tools" n={counts.managed} tip="Turns by AI tools other than Claude Code and Codex, counted only when they run in Lattice Aspect" />
      </div>
      <Explorer {...props} />
    </>}
  </>;
}

const breakdowns = ['day', 'model', 'provider', 'project', 'agent', 'session'] as const;
const columns = { total: 'Tokens', input: 'Fresh', cacheRead: 'Cache reads', cacheWrite: 'Cache writes', output: 'Output', reasoning: 'Reasoning', turns: 'Turns', counted: 'Replies' };
type SortKey = keyof typeof columns | 'name';

function Explorer({ rows, data, select, selection, choose }: Props) {
  const [by, setBy] = useState<BreakdownKey>('day');
  const [sort, orderBy] = useState<{ key: SortKey; asc: boolean }>({ key: 'name', asc: false });
  const [limit, show] = useState(15);
  const [query, find] = useState('');
  const list = useMemo(() => {
    const items = by === 'day' ? dailyRows(rows) : by === 'provider' ? byProvider(rows) : group(rows, by, data);
    return items.filter(b => (b.name + ' ' + b.value).toLowerCase().includes(query.toLowerCase())).sort((a, b) => {
      const k = sort.key, direction = sort.asc ? 1 : -1;
      if (k === 'name') return a.name.localeCompare(b.name) * direction;
      const left = a.totals[k], right = b.totals[k];
      if (left === undefined || right === undefined) return Number(left === undefined) - Number(right === undefined);
      return (left - right) * direction;
    });
  }, [rows, data, query, by, sort]);
  const available = (b: typeof list[number], k: keyof typeof columns) => {
    if (k === 'turns' && !b.rows.some(f => !f.origin)) return;
    if (k === 'counted' && !b.rows.some(f => f.origin !== 'summary')) return;
    return b.totals[k];
  };
  const heading = (key: SortKey, label: string) => <th key={key} scope="col" aria-sort={sort.key === key ? sort.asc ? 'ascending' : 'descending' : undefined}>
    <button type="button" onClick={() => orderBy({ key, asc: sort.key === key ? !sort.asc : key === 'name' })}>
      {label}{sort.key === key && (sort.asc ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}</button></th>;
  return <section className="ua-box uv-explorer" aria-label="Usage breakdown">
    <header className="ua-between">
      <div className="up-range">{breakdowns.map(k => <button type="button" key={k} aria-pressed={k === by} className={'up-range-key' + (k === by ? ' on' : '')} onClick={() => {
        setBy(k); orderBy({ key: k === 'day' ? 'name' : 'total', asc: false }); find(''); show(15);
      }}>{k === 'day' ? 'Daily' : captions[k]}</button>)}</div>
      <label className="ua-field"><input type="search" aria-label="Find in breakdown" placeholder="Filter rows" value={query} onChange={e => { find(e.target.value); show(15); }} /></label>
    </header>
    <div className="uv-table" role="region" aria-label="Scrollable token details" tabIndex={0}>
      <table aria-label="Usage by selection"><thead><tr>
        {heading('name', by === 'day' ? 'Date' : captions[by])}
        {Object.entries(columns).map(([key, label]) => heading(key as SortKey, label))}
        <th scope="col">Cache hit</th>
      </tr></thead><tbody>
        {list.slice(0, limit).map(b => <tr key={b.value}>
          <th scope="row"><button type="button" title={b.value || b.name} onClick={() => {
            if (by === 'day') choose(b.value);
            else { select({ ...selection, [by]: by === 'model' ? [b.value] : b.value }); find(''); }
          }}><span>{by === 'model' ? modelTitle(b) : b.name}</span><ChevronRight size={13} /></button></th>
          {(Object.keys(columns) as (keyof typeof columns)[]).map(k => <td key={k} title={exact(available(b, k))}>{fmt(available(b, k))}</td>)}
          <td>{percent(cacheRatio(b.rows))}</td>
        </tr>)}
      </tbody></table>
    </div>
    {!list.length && <p>No rows match this selection.</p>}
    <div className="ua-between">
      <small>Turns are the prompts sent, or each turn run in Lattice Aspect. Replies are the ones that reported their tokens.</small>
      {limit < list.length && <button type="button" className="btn sm" onClick={() => show(limit + 30)}>More · {list.length - limit} remaining</button>}
    </div>
    <details><summary>Exact totals</summary>
      {metrics(rows).map(([label, value]) => <div key={label} className="ua-between ua-detail"><span>{label}</span><b>{value}</b></div>)}
      <p>Missing counts show as dashes. Unassigned rows stay in the total. Token counts can’t show how many tool or API calls were made, or when a conversation was shortened to fit.</p>
    </details>
  </section>;
}
