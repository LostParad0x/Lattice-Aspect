import { useState, type ReactNode } from 'react';
import { sameWindow, type UsageHistoryReport, type UsageReading } from '@shared/usage-pace';
import type { UsageFact } from '@shared/usage-analytics';
import { ProviderMark } from '../agents/AgentsView';
import { Box, More, Plot } from './UsageChart';
import { clock, dateLabel, hours, metrics, quotaChange, readingsForDay, series, totals, percent } from './usage-analysis';
import type { UsageCard } from './usage-page-view';

export function Limits({ cards, open }: { cards: UsageCard[]; open: () => void }) {
  return <Box title="Plan limits" side={<More onClick={open}>View all</More>}>
    <small>Account-wide · All projects</small>
    {!cards.length && <p className="up-empty">No connected account has reported limits.</p>}
    {cards.slice(0, 4).map(c => <button key={c.id} type="button" className="ui-row ua-limit" title={c.title} onClick={open}>
      <span className="ua-between"><span className="ua-who">{c.mark && <ProviderMark p={c.mark} size={13} />}<b>{c.name}</b></span>
        <b>{c.headline} {c.unit}</b></span>
      {c.left !== undefined && <span className="up-bar"><i style={{ width: c.left + '%' }} /></span>}
      <small>{[c.state === 'stale' && 'Stale', c.sub || c.note?.text, c.stamp].filter(Boolean).join(' · ')}</small>
    </button>)}
    {cards.length > 4 && <More onClick={open}>{cards.length - 4} more accounts</More>}
  </Box>;
}

const leftAt = (r: UsageReading) => Math.max(0, 100 - r.usedPercent);

function delta(readings: UsageReading[]) {
  const { resets, points } = quotaChange(readings);
  const text = points === undefined ? (readings.length ? 'Not enough readings' : 'No readings') : Number(points.toFixed(2)) + ' pts used';
  return resets ? text + ' · ' + resets + (resets === 1 ? ' reset' : ' resets') : text;
}

function windows(history?: UsageHistoryReport) {
  return (history?.providers ?? []).flatMap(p => p.windows.map(w => ({
    key: p.provider + ':' + w.key, name: p.name + ' · ' + w.label, readings: w.readings ?? [], state: p.state,
  }))).filter(w => w.readings.length);
}

export function Allowances({ history, details, zone, now }: { history?: UsageHistoryReport; details: ReactNode; zone: string; now: number }) {
  const choices = windows(history);
  const [key, setKey] = useState('');
  const current = choices.find(w => w.key === key) ?? choices[0], all = current?.readings ?? [];
  const latest = all.at(-1);
  const stamp = new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const split: number[] = [];
  // Downsample dense histories at regular observation intervals. Always retain both sides of resets.
  const step = Math.max(1, Math.ceil(all.length / 120));
  const readings = all.filter((r, i) => {
    const before = all[i - 1], after = all[i + 1];
    return !before || !after || i % step === 0 || !sameWindow(before, r) || !sameWindow(r, after);
  });
  readings.forEach((r, i) => { if (i && !sameWindow(readings[i - 1]!, r)) split.push(i); });
  return <>
    <Box title="Account allowances" side={<small>All projects · {zone}</small>}>
      <p>Each limit belongs to the signed-in account. Project and agent filters don’t change it.</p>
      {current && latest ? <>
        <label className="ua-field">Window<select value={current.key} onChange={e => setKey(e.target.value)}>
          {choices.map(w => <option key={w.key} value={w.key}>{w.name}</option>)}
        </select></label>
        <div className="ua-figure"><strong>{Number(leftAt(latest).toFixed(2))}%</strong> left at last reading
          <span>{now - Date.parse(latest.at) > (history?.staleAfterMs ?? 0) ? 'Stale' : current.state}</span>
        </div>
        <Plot name="Allowance left" pct values={readings.map(leftAt)} labels={readings.map(r => stamp.format(new Date(r.at)))} selected={readings.length - 1} split={split} />
        <small>{all.length} readings · {delta(all)} · A break marks a reset or a new limit period. Readings are shown in order, not to a time scale.</small>
      </> : <p className="up-empty">{history ? 'No saved readings. Check the account cards below for sources and settings.' : 'Reading account history…'}</p>}
    </Box>
    {latest && <div className="ua-grid ua-even">
      <Box title="Recent readings">
        {all.slice(-5).reverse().map(r => <div className="ua-between ua-detail" key={r.at} title={r.source}><span>{stamp.format(new Date(r.at))}</span><b>{Number(leftAt(r).toFixed(2))}% left</b></div>)}
      </Box>
      <Box title="Window changes">
        <p>{latest.source}</p>
        <p>{latest.resetsAt ? (Date.parse(latest.resetsAt) <= now ? 'Last reset ' : 'Next reset ') + stamp.format(new Date(latest.resetsAt)) : 'Reset time not known'}</p>
        {split.length ? split.slice(-3).map(i => <p key={i}>{stamp.format(new Date(readings[i]!.at))} · {Number(leftAt(readings[i - 1]!).toFixed(1))}% → {Number(leftAt(readings[i]!).toFixed(1))}% left</p>) : <p>No reset seen between readings.</p>}
      </Box>
    </div>}
    {details}
  </>;
}

export function Compare({ rows, days, pair, change, history, zone }: {
  rows: UsageFact[]; days: string[]; pair: [string, string]; change: (p: [string, string]) => void; history?: UsageHistoryReport; zone: string;
}) {
  const [a, b] = pair, left = rows.filter(r => r.day === a), right = rows.filter(r => r.day === b);
  const before = totals(left).total, after = totals(right).total;
  const one = metrics(left), two = metrics(right), limits = windows(history);
  return <>
    <div className="ua-between"><h3>Compare days</h3><div className="ua-controls">
      {pair.map((day, i) => <label className="ua-field" key={i}>{i ? 'B' : 'A'}
        <input aria-label={i ? 'Second day' : 'First day'} type="date" min={days[0]} max={days.at(-1)} value={day}
          onChange={e => { const d = e.target.value; if (days.includes(d)) change(i ? [a, d] : [d, b]); }} />
      </label>)}
    </div></div>
    <div className="ua-grid">
      <Box title="Tokens by hour" side={<div className="ua-legend"><span>{dateLabel(a)}</span><span>{dateLabel(b)}</span></div>}>
        <div className="ua-figure"><strong>{before && after !== undefined ? percent((after - before) / before) : '—'}</strong> change from A to B</div>
        <Plot name="A and B by hour" labels={hours.map(clock)} values={series(left, hours, 'hour')} previous={series(right, hours, 'hour')} />
        <small>Full days · {zone} · Missing hours have no reading. Repeated clock hours are combined.</small>
      </Box>
      <Box title="Account changes" side={<small>All projects</small>}>
        <p>Only increases seen within one limit period count. Resets are shown separately.</p>
        <div className="ua-limits">{limits.map(w => <div key={w.key} className="ua-detail">
          <b>{w.name}</b>
          {pair.map((day, i) => <div key={i} className="ua-between"><span>{dateLabel(day)}</span><span>{delta(readingsForDay(w.readings, day, zone))}</span></div>)}
        </div>)}</div>
        {!limits.length && <small>No account readings available.</small>}
      </Box>
    </div>
    <Box title="Daily breakdown">
      <div className="up-table-wrap"><table className="ui-table ua-table">
        <thead><tr><th>Measure</th><th>A · {dateLabel(a)}</th><th>B · {dateLabel(b)}</th></tr></thead>
        <tbody>{one.map(([k, v], i) => <tr key={k}><th scope="row">{k}</th><td>{v}</td><td>{two[i]![1]}</td></tr>)}</tbody>
      </table></div>
      <small>Only reported counts are included. Cache hit rate is cache reads divided by fresh input, cache reads and reported cache writes, where both input and reads were reported. Reasoning is shown separately and is never added to output.</small>
    </Box>
  </>;
}
