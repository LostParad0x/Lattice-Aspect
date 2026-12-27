import { useMemo, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, ChevronsDownUp, ChevronsUpDown, Columns2, RefreshCw, Undo2 } from 'lucide-react';
import { byDay, calendar, type UsageAnalytics as Report, type UsageFact } from '@shared/usage-analytics';
import { fromSessions, type TokenRange } from '@shared/usage-tokens';
import type { UsageHistoryReport } from '@shared/usage-pace';
import type { ConnectedUsageReport } from '@shared/platform';
import type { UsageCard } from './usage-page-view';
import { activityNotes } from './usage-activity-view';
import { ActivitySection } from './UsageActivity';
import { Box, Breakdown, Composition, More, Plot, Trend } from './UsageChart';
import { Allowances, Compare, Limits } from './UsageAllowances';
import { Compute, Costs, initial } from './UsageResources';
import { UsageFilters, UsagePeriod } from './UsageFilters';
import { UsageDashboard } from './UsageDashboard';
import { UsageImport } from './UsageImport';
import { allUsage, periodDays, scopedReport, within, type Period, type Selection } from './usage-dashboard';
import { clock, dateLabel, exact, filterRows, fmt, group, hours, labelOf, metrics, nextDimension, percent, series, totals, views, type Dimension, type Filter, type View } from './usage-analysis';
import './usage-analytics.css';
import './usage-dashboard.css';

interface Place {
  view: View;
  /** A chart can carry a whole trail into Activity. New work choices apply to the day/hour only. */
  subset: Filter[];
  path: Filter[];
  day?: string;
  hour?: number;
}
const root = (view: View): Place => ({ view, path: [], subset: [] });
const headings: Record<Dimension, string> = { project: 'Projects', work: 'Work', task: 'Tasks', agent: 'Agents', session: 'Conversations', model: 'Models', action: 'Actions', local: 'Local models' };

function Summary({ rows, data }: { rows: UsageFact[]; data: Report }) {
  const first = rows[0];
  if (!first) return <Box title="Where it was used"><p className="up-empty">No activity in this selection.</p></Box>;
  const sources = new Set(rows.map(f => f.origin === 'summary' ? 'Imported summaries' : f.origin === 'external' || fromSessions(f.runtime) ? 'Saved conversations' : 'Run in Lattice Aspect'));
  return <Box title="Where it was used" side={<small>{[...sources].join(' · ')}</small>}>
    {(['project', 'work', 'agent', 'session', 'model'] as const).map(key => {
      const groups = group(rows, key, data);
      return <div key={key} className="ua-between ua-detail"><span>{headings[key]}</span><b>{groups.length === 1 ? groups[0]!.name : groups.length}</b></div>;
    })}
    {first.actionId && rows.every(f => f.actionId === first.actionId) && <p>Action · {first.actionId}</p>}
    {first.sessionId && rows.every(f => f.sessionId === first.sessionId) && <p>Session · {first.sessionId}</p>}
    {rows.some(r => r.worker) && <small>Subagents contribute tokens without additional user turns.</small>}
  </Box>;
}

function Calendar({ rows, days, day, choose }: { rows: UsageFact[]; days: string[]; day: string; choose: (d: string) => void }) {
  const values = series(rows, days), high = Math.max(1, ...values.map(v => v ?? 0));
  const offset = (new Date(days[0]! + 'T00:00:00Z').getUTCDay() + 6) % 7;
  const cols = Math.ceil((offset + days.length) / 7);
  return <Box title="Daily activity" side={<small>Last 90 days</small>}>
    <div className="ua-calendar" style={{ gridTemplateColumns: 'auto repeat(' + cols + ', minmax(0, 1fr))' }}>
      {['Mon', '', 'Wed', '', 'Fri', '', 'Sun'].map((s, i) => <small key={i} style={{ gridColumn: 1, gridRow: i + 1 }}>{s}</small>)}
      {days.map((d, i) => {
        const n = values[i], label = d + ' · ' + (n === undefined ? 'No reading' : exact(n) + ' tokens');
        return <button key={d} type="button" aria-label={label} title={label} aria-current={d === day ? 'date' : undefined} onClick={() => choose(d)}
          style={{ gridColumn: Math.floor((i + offset) / 7) + 2, gridRow: (i + offset) % 7 + 1,
            background: n === undefined ? undefined : 'rgb(var(--id-rgb) / ' + (.17 + .83 * Math.sqrt(n / high)) + ')' }} />;
      })}
    </div>
    <div className="ua-between"><small>{dateLabel(days[0]!)}</small><small>Faint cells have no reading</small><small>{dateLabel(days.at(-1)!)}</small></div>
  </Box>;
}

interface Props {
  data: Report;
  direct?: Report;
  lastCheck?: number;
  compact?: boolean;
  toggle?: () => void;
  cards: UsageCard[];
  now: number;
  range: TokenRange;
  onRange: (n: TokenRange) => void;
  connected?: ConnectedUsageReport;
  history?: UsageHistoryReport;
  details: ReactNode;
  refresh: () => void;
  refreshing: boolean;
  onNavigate?: () => void;
}

export function UsageAnalytics({ data: combined, direct, lastCheck, compact = false, toggle, cards, now, range, onRange, connected, history, details, refresh, refreshing, onNavigate }: Props) {
  const [selection, setSelection] = useState<Selection>(allUsage);
  const [special, setSpecial] = useState<Exclude<Period, number>>();
  const [groupBy, groupAs] = useState<Dimension>();
  const scope = selection.project;
  const data = useMemo(() => scopedReport(combined, selection), [combined, selection]);
  const [place, setPlace] = useState<Place>(() => root('Overview'));
  const [back, setBack] = useState<Place[]>([]);
  const [comparing, compare] = useState(false);
  const [dates, setDates] = useState<[string, string]>();
  const [inputs, edit] = useState(initial);
  const { view, path, subset, hour } = place;
  const days = useMemo(() => calendar(data.today, 90), [data.today]);
  const effective = special ?? range;
  const period = useMemo(() => {
    const selection = periodDays(data.today, effective);
    return selection.length ? selection : calendar(data.today, range);
  }, [data.today, effective, range]);
  const base = useMemo(() => subset.length ? filterRows(data.facts, undefined, subset) : data.facts, [data.facts, subset]);
  const daily = view === 'Activity';
  const latest = useMemo(() => base.reduce((d, f) => f.day > d ? f.day : d, '') || data.today, [base, data.today]);
  const selected = place.day && days.includes(place.day) ? place.day : latest;
  const dayRows = daily ? base.filter(f => f.day === selected) : [];
  const slice = daily ? dayRows.filter(f => hour === undefined || f.hour === hour) : base;
  const scoped = path.length ? filterRows(slice, undefined, path) : slice;
  const rows = useMemo(() => daily ? scoped : scoped.filter(f => within(f, period)), [daily, scoped, period]);
  const selectedDays = daily ? days : period;
  const rangeEnabled = !daily && view !== 'Allowances' && !comparing;
  const constraintDays = comparing ? days : selectedDays;
  const move = (to: Place, keep = true) => {
    setBack(stack => keep ? [...stack.slice(-15), place] : []);
    setPlace(to);
    groupAs(undefined);
    compare(false);
    onNavigate?.();
  };
  const tab = (v: View) => move(root(v), false);
  const change = (next: Selection) => {
    setSelection(next);
    setPlace({ ...place, subset: [], path: [], hour: undefined });
    setBack([]); groupAs(undefined);
    edit({ ...inputs, duration: '', power: '', energy: '' });
  };
  const pick = (n: Period) => {
    setSpecial(typeof n === 'number' ? undefined : n);
    if (typeof n === 'number') onRange(n);
    edit({ ...inputs, duration: '', power: '', energy: '' });
  };
  const open = (f: Filter) => {
    if (view === 'Overview') {
      const next = f.key === 'agent' ? 'Agents' : 'Projects';
      move({ ...root(next), path: [f] });
    } else move({ ...place, path: [...path, f] });
  };
  const narrowDay = (day: string, nextHour?: number) => {
    // Keep the chart that brought us here, drop drill steps tied to a different day or hour.
    setBack(stack => stack.filter(p => p.view !== 'Activity'));
    setPlace({ ...place, day, hour: nextHour, path: [] });
  };
  const trail: Filter[] = view === 'Compute' ? [{ key: 'local', name: 'Local models', value: 'local' }] : [...subset, ...path];
  const choose = (day: string, hour?: number) => {
    if (compact) toggle?.();
    move({ ...root('Activity'), day, hour, subset: trail });
  };
  const used = [...subset, ...path];
  const levels = (['project', 'agent', 'model', 'session', 'work', 'task', 'action'] as const).filter(k =>
    !used.some(f => f.key === k) && (k !== 'task' || rows.some(r => r.taskId)) && (k !== 'action' || rows.some(r => r.actionId)));
  const drill = groupBy && levels.some(k => k === groupBy) ? groupBy : nextDimension(view, used, rows);
  const exploring = view === 'Projects' || view === 'Agents' || view === 'Models' || daily;
  const breakdown = exploring && !comparing && drill ? <Breakdown key={drill + path.length} data={data} items={group(rows, drill, data)} open={open} title={headings[drill]}
    more={<label className="ua-field">Group by<select aria-label="Group breakdown by" value={drill} onChange={e => groupAs(e.target.value as Dimension)}>
      {levels.map(k => <option key={k} value={k}>{headings[k]}</option>)}</select></label>} /> : null;
  const metricsBox = <Box title="Token details">{metrics(rows).map(([k, value]) => <div key={k} className="ua-between ua-detail"><span>{k}</span><b>{value}</b></div>)}</Box>;
  const props = { data, rows, dates: period, inputs, scope, edit };
  const compareDays: [string, string] = dates && dates.every(d => days.includes(d)) ? dates : [days[Math.max(0, days.indexOf(selected) - 1)]!, selected];
  const title = comparing ? 'Compare' : view;
  const goBack = () => {
    if (comparing) compare(false);
    else if (back.length) { setPlace(back.at(-1)!); setBack(back.slice(0, -1)); }
    onNavigate?.();
  };
  const summary = totals(rows);
  const subsetTitle = trail.map(f => f.name).join(' › ');
  const work = scope === undefined ? 'project' : 'work';
  const reportDay = new Date(data.today + 'T12:00:00').getTime();
  return <div className={'ua uv' + (compact ? ' uv-compact' : '')}>
    <header className="ua-between ua-header">
      <div className="ua-controls">
        <h2>Usage</h2>
        {(view !== 'Allowances' || comparing) && <UsageFilters data={combined} days={constraintDays} selection={selection} change={change} />}
        {view === 'Allowances' && !comparing && <small>Whole account. Your filters still apply to the other views.</small>}
      </div>
      <div className="ua-controls">
        {rangeEnabled && <UsagePeriod today={data.today} period={effective} days={period} change={pick} />}
        {toggle && <button type="button" className="btn sm" aria-expanded={!compact} onClick={() => { if (!compact) tab('Overview'); toggle(); }}>
          {compact ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}{compact ? 'Explore' : 'Collapse'}</button>}
        {!compact && <button type="button" className="btn sm" aria-pressed={comparing} onClick={() => {
          if (comparing) goBack();
          else { if (daily) setDates([days[Math.max(0, days.indexOf(selected) - 1)]!, selected]); compare(true); onNavigate?.(); }
        }}>{comparing ? <ArrowLeft size={14} /> : <Columns2 size={14} />}{comparing ? 'Back' : 'Compare days'}</button>}
        <button type="button" className="btn sm ghost" aria-label="Refresh usage" title="Read reports again" disabled={refreshing} onClick={refresh}><RefreshCw size={14} className={refreshing ? 'up-spin' : undefined} /></button>
      </div>
    </header>
    {!compact && <div className="ua-between uv-nav"><nav aria-label="Usage views">{views.map(v => <button key={v} type="button" aria-current={v === title ? 'page' : undefined} onClick={() => tab(v)}>{v}</button>)}</nav>
      {direct && <UsageImport data={direct} />}</div>}
    {view === 'Overview' && !comparing && <small>Usage combines activity from supported tools, including work outside Lattice Aspect.</small>}
    {rangeEnabled && view !== 'Overview' && <small>{period[0]} – {period.at(-1)} · {data.zone}</small>}
    {combined !== direct && data.facts.some(f => f.origin === 'summary') && <small>Includes imported days, which have no conversation or cost details.</small>}
    {(data.indexing || data.incomplete || data.gaps > 0) && <div className="up-banner" role="status">
      {data.indexing ? 'Still reading your saved conversations. ' : ''}{data.incomplete ? 'Some saved conversations couldn’t be read in full. ' : ''}
      {data.gaps > 0 && data.gaps + ' days include tokens that couldn’t be matched to a project or agent. They appear under Unassigned.'}
    </div>}
    {((trail.length > 0 && (comparing || view !== 'Compute')) || (!comparing && back.length > 0)) && <div className="ua-controls ua-trail">
      {!comparing && back.length > 0 && <button type="button" className="btn sm ghost" onClick={goBack}><ArrowLeft size={13} /> Back</button>}
      {comparing ? <small>{subsetTitle}</small> : <>
        <button type="button" onClick={() => tab(view)}>{daily ? 'All activity' : view}</button>
        {trail.map((f, i) => <span key={i}><ChevronRight size={12} />
          <button type="button" onClick={() => move({ ...place, subset: subset.slice(0, i + 1), path: path.slice(0, Math.max(0, i + 1 - subset.length)) })}>{f.name}</button>
        </span>)}
      </>}
    </div>}
    {comparing ? <Compare days={days} rows={filterRows(data.facts, undefined, trail)} pair={compareDays} change={setDates} history={history} zone={data.zone} /> :
      view === 'Allowances' ? <Allowances history={history} details={details} zone={data.zone} now={now} /> :
      view === 'Costs' ? <Costs {...props} compute={() => tab('Compute')} /> :
      view === 'Compute' ? <Compute {...props} rows={base} connected={connected} choose={choose} /> :
      view === 'Overview' ? <>
        <UsageDashboard allData={combined} data={data} compact={compact} days={period} selection={selection} select={change} rows={rows} choose={choose} />
        {!compact && <div className="ua-grid">
          <Calendar rows={base} days={days} day={selected} choose={choose} />
          <Limits cards={cards} open={() => tab('Allowances')} />
        </div>}
        {!compact && <div className="ua-grid">
          <Breakdown compact title={work === 'project' ? 'Projects' : 'Work in this project'} data={data} items={group(rows, work, data)} open={open} more={<More onClick={() => tab('Projects')}>Explore</More>} />
          <Breakdown compact title="Top agents" data={data} items={group(rows, 'agent', data)} open={open} more={<More onClick={() => tab('Agents')}>View all</More>} />
        </div>}
      </> : daily ? <>
        <div className="ua-grid">
          <Calendar rows={base} days={days} day={selected} choose={day => narrowDay(day)} />
          <Box title={dateLabel(selected) + ', ' + selected.slice(0, 4)} side={hour === undefined ? <small>Daily</small> :
            <button type="button" className="btn sm ghost" onClick={() => narrowDay(selected)}><Undo2 size={13} /> Full day</button>}>
            <div className="ua-figure"><strong title={exact(summary.total)}>{fmt(summary.total)}</strong> tokens</div>
            <p>{hour !== undefined && clock(hour) + ' · '}{rows.some(f => !f.origin) ? exact(summary.turns) + ' recorded turns' : rows.length ? 'Turn count unavailable' : 'No reading'} · {data.zone}</p>
            <Composition rows={rows} />
          </Box>
        </div>
        <Box title="Tokens by hour" side={<small>{dateLabel(selected)} · {data.zone}</small>}>
          <Plot name="Tokens by hour" bars selected={hour} labels={hours.map(clock)} values={series(dayRows, hours, 'hour')} choose={h => narrowDay(selected, hour === h ? undefined : h)} />
          <small>Select an hour to narrow the work below. Repeated clock hours are combined.{dayRows.some(r => r.hour === undefined) && ' Some counts have no recorded hour.'}</small>
        </Box>
        {breakdown}
        {(path.length > 0 || !drill) && <div className="ua-grid ua-even"><Summary rows={rows} data={data} />{metricsBox}</div>}
        <ActivitySection supplemental={new Set(base.filter(f => f.origin).map(f => f.runtime))} key={selected + ':' + hour + ':' + subsetTitle} report={{ ...data.report, rows: byDay(path.length ? filterRows(base, undefined, path) : base) }}
          selection={{ day: selected, label: selected + (hour !== undefined ? ' · ' + clock(hour) : '') + ' · ' + data.zone + '.', report: { ...data.report, rows: byDay(rows) } }}
          range={range} now={reportDay} onRange={pick} onDay={day => move({ ...root('Activity'), day, subset: trail })} />
      </> : <>
        <div className="ua-grid">
          <Trend data={data} rows={scoped} dates={period} title={path.at(-1)?.name ?? view + ' · Token activity'} choose={choose} />
          {path.length ? <Summary rows={rows} data={data} /> : <Largest rows={rows} data={data} dimension={drill!} open={open} />}
        </div>
        {breakdown}
        {(path.length > 0 || !breakdown) && metricsBox}
      </>}
    {!compact && <footer>
      <small>Saved conversations and replies run in Lattice Aspect · {data.zone} · Read {new Date(lastCheck ?? data.report.checkedAt).toLocaleString(undefined, { timeZone: data.zone })}</small>
      <details><summary>Where these figures come from</summary>
        {data.facts.some(f => f.origin) && <p>The notes below cover the app’s own counts. Gemini and OpenCode history and imported summaries can add tokens without a prompt count.</p>}
        {data.antigravityHistory && <p>Gemini totals include tokens that Antigravity records in desktop and command-line conversations, including cached input.
          The app never estimates tokens from message length. Gemini conversations left out because the app couldn’t read a transcript: {data.antigravityHistory.missing}.</p>}
        {activityNotes(data.report, true).map(note => <p key={note}>{note}</p>)}
        <p>Today isn’t over yet. Missing figures are left blank. Unassigned holds older counts and anything that couldn’t be matched to a project or agent. Dates follow the clock of the PC that runs Lattice Aspect.</p>
        {(['claude', 'codex'] as const).map(r => <p key={r}>{r === 'claude' ? 'Claude Code' : 'Codex'} · {data.report.sources?.[r]?.since ?? 'No counts yet'}</p>)}
      </details>
    </footer>}
  </div>;
}

function Largest({ rows, data, dimension, open }: { rows: UsageFact[]; data: Report; dimension: Dimension; open: (f: Filter) => void }) {
  const item = group(rows, dimension, data)[0], all = totals(rows).total;
  return <Box title="Largest share">
    {item ? <>
      <div className="ua-figure"><strong>{percent(all && item.totals.total !== undefined ? item.totals.total / all : undefined)}</strong></div>
      <More onClick={() => open({ key: dimension, name: item.name, value: item.value })}>{labelOf(item.rows[0]!, dimension, data)}</More>
      <Composition rows={item.rows} />
    </> : <p className="up-empty">No activity in this selection.</p>}
  </Box>;
}
