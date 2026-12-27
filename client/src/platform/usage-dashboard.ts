import { calendar, type UsageAnalytics, type UsageFact } from '@shared/usage-analytics';
import { TOKEN_KEEP_DAYS, type TokenRange } from '@shared/usage-tokens';
import { group, nameOf, totals, valueOf, type Bucket } from './usage-analysis';

export const fields = ['project', 'provider', 'model', 'agent', 'session'] as const;
export type Field = typeof fields[number];
export const captions = { project: 'Projects', provider: 'Providers', model: 'Models', agent: 'Agents', session: 'Conversations' };
export interface Selection {
  project?: string;
  provider?: string;
  model: string[];
  agent?: string;
  session?: string;
}
export const allUsage: Selection = { model: [] };
export type Period = TokenRange | 'today' | 'month' | [string, string];

export function periodDays(today: string, period: Period) {
  if (typeof period === 'number') return calendar(today, period);
  if (period === 'today') return [today];
  const retained = calendar(today, TOKEN_KEEP_DAYS);
  if (period === 'month') return retained.filter(d => d.slice(0, 7) === today.slice(0, 7));
  return retained.filter(d => d >= period[0] && d <= period[1]);
}

type Entry = UsageFact | UsageAnalytics['costs'][number];
export function matches(f: Entry, pick: Selection) {
  return (pick.project === undefined || (f.projectId ?? '') === pick.project)
    && (pick.provider === undefined || nameOf(f) === pick.provider)
    && (pick.agent === undefined || (f.agentId ?? '') === pick.agent)
    && (pick.session === undefined || valueOf(f, 'session') === pick.session)
    && (!pick.model.length || pick.model.includes(valueOf(f, 'model')));
}

export function within(row: { day: string }, days: string[]) {
  return days.length > 0 && row.day >= days[0]! && row.day <= days[days.length - 1]!;
}

/** Native costs use a managed session id while native counts use a file id. Match
 * by action when possible. A missing association cannot satisfy a named filter. */
export function scopedReport(data: UsageAnalytics, pick: Selection) {
  if (fields.every(k => k === 'model' ? !pick.model.length : pick[k] === undefined)) return data;
  const linked = new Map<string, UsageFact>();
  if (data.costs.length) for (const row of data.facts) if (row.actionId) linked.set(row.actionId, row);
  const facts = data.facts.filter(f => matches(f, pick));
  const costs = data.costs.filter(c => {
    const link = c.actionId ? linked.get(c.actionId) : undefined;
    return matches(link ? { ...c, sessionId: link.sessionId, agentId: link.agentId ?? c.agentId,
      projectId: link.projectId ?? c.projectId, model: c.model ?? link.model } : c, pick);
  });
  return { ...data, facts, costs };
}

export function reportedCost(rows: UsageFact[], costs: UsageAnalytics['costs'], days: string[]) {
  let amount: number | undefined;
  for (const f of rows) if (f.reportedCostUsd !== undefined && within(f, days)) amount = (amount ?? 0) + f.reportedCostUsd;
  for (const c of costs) if (within(c, days)) amount = (amount ?? 0) + c.reportedCostUsd;
  return amount;
}

export function byProvider(rows: UsageFact[]) {
  const parts = new Map<string, UsageFact[]>();
  for (const f of rows) {
    const provider = nameOf(f);
    const list = parts.get(provider);
    if (list) list.push(f);
    else parts.set(provider, [f]);
  }
  return Array.from(parts, ([name, facts]) => ({ name, value: name, rows: facts, totals: totals(facts),
    models: new Set(facts.flatMap(f => f.model ? [f.model] : [])).size }))
    .sort((a, b) => (b.totals.total ?? -1) - (a.totals.total ?? -1) || a.name.localeCompare(b.name));
}

export function optionsFor(data: UsageAnalytics, days: string[], pick: Selection, key: Field) {
  // A facet offers siblings even while one of its values is selected.
  const other = key === 'model' ? { ...pick, model: [] } : { ...pick, [key]: undefined };
  const facts = data.facts.filter(f => within(f, days) && matches(f, other));
  return key === 'provider' ? byProvider(facts) : group(facts, key, data);
}

export function modelTitle(b: Pick<Bucket, 'name' | 'value' | 'rows'>) {
  return b.value ? nameOf(b.rows[0]!) + ' · ' + b.name : 'Unassigned model';
}

export type BreakdownKey = Field | 'day';
export function dailyRows(rows: UsageFact[]) {
  const byDate = new Map<string, UsageFact[]>();
  for (const f of rows) {
    const list = byDate.get(f.day);
    if (list) list.push(f);
    else byDate.set(f.day, [f]);
  }
  return Array.from(byDate, ([day, facts]) => ({ value: day, name: day, rows: facts, totals: totals(facts) }));
}
