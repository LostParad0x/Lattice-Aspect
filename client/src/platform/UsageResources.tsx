import type { ConnectedUsageReport } from '@shared/platform';
import type { UsageAnalytics, UsageFact } from '@shared/usage-analytics';
import { Box, More, Trend } from './UsageChart';
import { amount, blankPrices, equivalent, fmt, group, partNames, parts, percent, totals, type Prices } from './usage-analysis';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const usd = (n?: number) => n === undefined ? 'Unavailable' : dollars.format(n);
const numeric = { type: 'number', min: 0, step: 'any', max: 1e9, placeholder: 'Unknown' } as const;
export interface Assumptions {
  prices: Record<string, Prices>;
  subscription: string;
  power: string;
  duration: string;
  energy: string;
  electricity: string;
}
export const initial: Assumptions = { prices: {}, subscription: '', power: '', duration: '', energy: '', electricity: '' };
interface Props {
  data: UsageAnalytics;
  scope?: string;
  rows: UsageFact[];
  dates: string[];
  inputs: Assumptions;
  edit: (v: Assumptions) => void;
}

export function Costs({ data, rows, dates, inputs, edit, compute }: Props & { compute: () => void }) {
  const models = group(rows.filter(f => f.runtime !== 'local' && f.total !== undefined), 'model', data);
  const estimates = models.map(m => {
    const prices = inputs.prices[m.value] ?? blankPrices();
    return { ...m, prices, ...equivalent(m.rows, prices) };
  });
  const priced = estimates.filter(e => e.cost !== undefined);
  const tokens = estimates.reduce((n, e) => n + (e.totals.total ?? 0), 0);
  const covered = priced.reduce((n, e) => n + e.tokens, 0);
  const native = data.costs.filter(r => r.day >= dates[0]! && r.day <= dates.at(-1)!);
  const reported = [...native, ...rows].filter(r => r.reportedCostUsd !== undefined);
  const set = (key: string, prices: Prices) => edit({ ...inputs, prices: { ...inputs.prices, [key]: prices } });
  return <>
    <div className="ua-grid ua-even">
      <Box title="API equivalent" side={<small>Optional estimate</small>}>
        <div className="ua-figure"><strong>{usd(priced.length ? priced.reduce((n, e) => n + e.cost!, 0) : undefined)}</strong></div>
        <p>{fmt(covered)} of {fmt(tokens)} tokens priced, not counting local models. Enter each model’s rates and their start date below. Partial counts, missing rates and unknown models are left out.</p>
        <small>For comparison only. No subscription, electricity or billing adjustments are included.</small>
      </Box>
      <Box title="Reported cost" side={<small>From the AI tools</small>}>
        <div className="ua-figure"><strong>{usd(reported.length ? reported.reduce((n, r) => n + r.reportedCostUsd!, 0) : undefined)}</strong></div>
        <p>{reported.length} {reported.length === 1 ? 'cost figure' : 'cost figures'} in this selection. Some AI tools don’t report costs. This isn’t a bill.</p>
        <More onClick={compute}>Local electricity and remote compute</More>
      </Box>
    </div>
    <Box title="Estimates by model" side={<small>Your USD rates per million tokens</small>}>
      <p>Rates apply from the date you enter. Each category is priced once. Reasoning is never priced twice. Where cache detail is missing, the model’s reported input is priced as fresh. Inputs last until this panel closes.</p>
      {!estimates.length && <p className="up-empty">No usage outside your local models in this selection.</p>}
      {estimates.map(m => <div key={m.value} className="ua-detail">
        <div className="ua-between"><b>{m.value || 'Unassigned'} · {fmt(m.totals.total)} tokens</b><b>{usd(m.cost)}</b></div>
        {m.value && <fieldset className="ua-inputs"><legend>{m.name} · {fmt(m.tokens)} tokens covered</legend>
          <label>Effective date<input type="date" max={data.today} value={m.prices.since} onChange={e => set(m.value, { ...m.prices, since: e.target.value })} /></label>
          {parts.map((k, i) => <label key={k}>{partNames[i]}<input {...numeric} value={m.prices[k]} onChange={e => set(m.value, { ...m.prices, [k]: e.target.value })} /></label>)}
        </fieldset>}
      </div>)}
    </Box>
    <Box title="Subscriptions" side={<small>All accounts · Separate from usage</small>}>
      <label className="ua-field">Monthly fees in USD<input {...numeric} value={inputs.subscription} onChange={e => edit({ ...inputs, subscription: e.target.value })} /></label>
      <p>{usd(amount(inputs.subscription))} · Enter the combined monthly amount from your statements. This amount stays account-wide and is never allocated to a project.</p>
    </Box>
  </>;
}

export function electricity(inputs: Assumptions) {
  const watts = amount(inputs.power), duration = amount(inputs.duration), measured = amount(inputs.energy), price = amount(inputs.electricity);
  const energy = measured ?? (watts === undefined || duration === undefined ? undefined : watts * duration / 1000);
  return { measured, energy, cost: energy === undefined || price === undefined ? undefined : energy * price };
}

export function Compute({ data, scope, rows, dates, inputs, edit, connected, choose }: Props & { connected?: ConnectedUsageReport; choose: (day: string) => void }) {
  const local = rows.filter(f => f.runtime === 'local'), period = rows.filter(f => f.day >= dates[0]! && f.day <= dates.at(-1)!);
  const here = period.filter(f => f.runtime === 'local'), all = totals(period), localTotal = totals(here);
  const cloud = totals(period.filter(f => f.runtime !== 'local' && f.runtime !== 'opencode'));
  const { measured, energy, cost } = electricity(inputs);
  const servers = connected?.agents.filter(a => a.local?.kind === 'server') ?? [];
  const fields = [['duration', 'GPU time (hours)'], ['power', 'Average watts'], ['energy', 'Metered kWh'], ['electricity', 'USD per kWh']] as const;
  const recorded = data.remote?.filter(r => scope === undefined || (r.projectId ?? '') === scope) ?? [];
  return <>
    <div className="ua-grid">
      <Trend data={data} rows={local} dates={dates} title="Local models" choose={choose} />
      <Box title="Local share" side={<small>Strata and Hermes</small>}>
        <div className="ua-figure"><strong>{percent(all.total && localTotal.total !== undefined ? localTotal.total / all.total : undefined)}</strong> of counted tokens</div>
        {group(here, 'model', data).map(m => <div className="ua-between ua-detail" key={m.value}><span>{m.value || m.name}</span><b>{fmt(m.totals.total)}</b></div>)}
        <div className="ua-between ua-detail"><span>Cloud providers</span><b>{fmt(cloud.total)}</b></div>
        <div className="ua-between ua-detail"><span>OpenCode, local or cloud not known</span><b>{fmt(totals(period.filter(f => f.runtime === 'opencode')).total)}</b></div>
        <small>Grouped by AI tool. A local tool can still use a model server on another PC.</small>
      </Box>
    </div>
    <div className="ua-grid ua-even">
      <Box title="Local servers" side={<small>Latest reading · All projects</small>}>
        {!servers.length && <p>Nothing reported yet. A model server you set up in Local models can report its model and speed.</p>}
        {servers.map(a => {
          const r = a.local!;
          return <div key={a.id} className="ua-detail">
            <b>{a.name} · {r.state ?? 'Unavailable'}</b>
            <p>{r.model ?? 'Model unavailable'} · {a.observedAt ? new Date(a.observedAt).toLocaleString(undefined, { timeZone: data.zone }) : 'Time not known'}</p>
            <p>Device you set · {data.devices?.[r.endpoint ?? ''] ?? 'Unavailable'}</p>
            <p>Last speed · {r.decodeTokensPerSecond === undefined ? 'Unavailable' : r.decodeTokensPerSecond + ' tokens/s'}</p>
            <p>VRAM · {r.vramUsedMib === undefined ? 'Unavailable' : fmt(r.vramUsedMib) + ' MiB used'}</p>
          </div>;
        })}
      </Box>
      <Box title="Electricity estimate" side={<small>Your measurements</small>}>
        <div className="ua-figure"><strong>{usd(cost)}</strong></div>
        <p>Energy · {energy === undefined ? 'Unavailable' : Number(energy.toFixed(4)) + ' kWh ' + (measured !== undefined ? 'from your meter' : 'from watts × hours ÷ 1,000')}</p>
        <fieldset className="ua-inputs"><legend>For this project selection and period</legend>
          {fields.map(([k, label]) => <label key={k}>{label}<input {...numeric} value={inputs[k]} onChange={e => edit({ ...inputs, [k]: e.target.value })} /></label>)}
        </fieldset>
        <small>Enter metered kWh or measured hours and average power, plus your tariff. If you enter both, the metered kWh is used. Token counts can’t show GPU hours.</small>
      </Box>
    </div>
    <Box title="Rented machines" side={<small>Last saved cost · Whole rental</small>}>
      <p>Up to 100 recent rentals. Each saved estimate covers the whole rental. It follows the project filter, but not the period, model, agent or conversation filters. Opening this page doesn’t ask the provider for a new figure.</p>
      {data.meterError ? <p>Couldn’t read the saved costs.</p> : !recorded.length ? <p>No rental costs saved for this selection.</p> :
        recorded.map(r => <div className="ua-between ua-detail" key={r.id}>
          <span>{r.driver} · {new Date(r.at).toLocaleString(undefined, { timeZone: data.zone })} · Estimated rate with a time limit
            {r.hourlyUsd !== undefined && ' · ' + usd(r.hourlyUsd) + '/h'}
            {r.elapsedSeconds !== undefined && ' · ' + Number((r.elapsedSeconds / 3600).toFixed(3)) + ' h from the start to this reading'}
          </span>
          <b>{usd(r.amount)}{r.uncertain ? ' · Uncertain' : ''}</b>
        </div>)}
    </Box>
  </>;
}
