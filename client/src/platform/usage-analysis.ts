import { accumulate, cacheRatio, type UsageAnalytics, type UsageFact } from '@shared/usage-analytics';
import { LOCAL_RUNTIME_NAMES, TOKEN_RUNTIMES, dayOf, fromSessions, type TokenDayRuntime, type TokenUsageReport } from '@shared/usage-tokens';
import { RUNTIME_NAME, runtimeLabel } from '@shared/identity';
import { sameWindow, type UsageReading } from '@shared/usage-pace';

export const views = ['Overview', 'Activity', 'Projects', 'Agents', 'Models', 'Allowances', 'Costs', 'Compute'] as const;
export type View = typeof views[number];
export type Dimension = 'project' | 'work' | 'task' | 'agent' | 'session' | 'model' | 'action' | 'local';
export interface Filter { key: Dimension; value: string; name: string }
export interface Bucket extends Filter {
  totals: TokenDayRuntime;
  rows: UsageFact[];
}
export const missing = 'Unassigned';
export const shortId = (id: string) => id.length <= 14 ? id : id.slice(0, 7) + '…' + id.slice(-5);
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const dateText = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export const fmt = (n?: number) => n === undefined ? '—' : compact.format(n);
export const exact = (n?: number) => n === undefined ? 'Not reported' : n.toLocaleString('en-US');
export const percent = (n?: number) => n === undefined ? '—' : (n * 100).toLocaleString('en-US', { maximumFractionDigits: 1 }) + '%';
export const dateLabel = (day: string) => dateText.format(new Date(day + 'T12:00:00Z'));
export const clock = (hour: number) => String(hour).padStart(2, '0') + ':00';
export const nameOf = (f: Pick<UsageFact, 'localRuntime' | 'runtime'>) => f.localRuntime ? LOCAL_RUNTIME_NAMES[f.localRuntime] : RUNTIME_NAME[f.runtime];
export const hours = Array.from({ length: 24 }, (_, h) => h);

/** A listener with only the original day totals uses the same views, with explicitly missing detail. */
export function aggregateHistory(report: TokenUsageReport): UsageAnalytics {
  const facts: UsageFact[] = [];
  for (const { day, runtimes } of report.rows) for (const runtime of TOKEN_RUNTIMES) {
    const row = runtimes[runtime];
    if (row) facts.push({ ...row, day, runtime, legacy: true });
  }
  return { facts, report, today: dayOf(Date.parse(report.checkedAt)), zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    projects: {}, teams: {}, participants: {}, gaps: report.rows.length, indexing: Object.values(report.sources ?? {}).some(s => !!s.reading),
    incomplete: false, costs: [] };
}

export function totals(rows: readonly UsageFact[]) {
  const sum: TokenDayRuntime = { turns: 0, counted: 0 };
  for (const f of rows) accumulate(sum, f);
  return sum;
}

export function series(rows: readonly UsageFact[], keys: readonly (number | string)[], by: 'day' | 'hour' = 'day') {
  const sums = new Map<string | number, number>();
  for (const f of rows) {
    const key = f[by];
    if (key !== undefined && f.total !== undefined) sums.set(key, (sums.get(key) ?? 0) + f.total);
  }
  return keys.map(d => sums.get(d));
}

export function valueOf(f: Omit<UsageFact, 'turns' | 'counted'>, key: Dimension): string {
  switch (key) {
    case 'project': return f.projectId ?? '';
    case 'agent': return f.agentId ?? '';
    case 'session': return f.sessionId ? f.runtime + ':' + f.sessionId : '';
    case 'model': return f.model ? nameOf(f) + ' / ' + f.model : '';
    case 'work':
      if (f.runId) return (f.swarm ? 'Swarm' : 'Team') + ':' + (f.teamId ?? '') + ':' + f.runId;
      if (f.teamId) return 'Team:' + f.teamId;
      return f.sessionId ? (f.swarm ? 'Swarm session' : f.worker ? 'Subagent' : f.actionId ? 'Direct' : 'Session') + ':' + f.runtime + ':' + f.sessionId : '';
    case 'task': return f.taskId ?? f.actionId ?? '';
    case 'action': return f.actionId ?? '';
    case 'local': return f.runtime === 'local' ? 'local' : 'other';
  }
}

export function labelOf(f: UsageFact, key: Dimension, data: UsageAnalytics) {
  const id = valueOf(f, key);
  if (!id) return missing;
  switch (key) {
    case 'project': return data.projects[id] ?? 'Project ' + shortId(id);
    case 'agent': return data.participants[id]?.name ?? (f.localRuntime ? nameOf(f) : runtimeLabel(f.runtime)) + ' · ' + shortId(id);
    case 'work': return [id.split(':')[0], f.teamId && data.teams[f.teamId], shortId(f.runId ?? f.teamId ?? f.sessionId!)].filter(Boolean).join(' · ');
    case 'model': return f.model!;
    case 'task': return (f.taskId ? 'Task ' : 'Action ') + shortId(id);
    case 'session': return nameOf(f) + ' · ' + shortId(f.sessionId!);
    case 'action': return 'Action ' + shortId(id);
    case 'local': return 'Local models';
  }
}

export function filterRows(rows: readonly UsageFact[], scope: string | undefined, filters: readonly Filter[]) {
  return rows.filter(f => (scope === undefined || (f.projectId ?? '') === scope) && filters.every(c => valueOf(f, c.key) === c.value));
}

export function group(rows: readonly UsageFact[], key: Dimension, data: UsageAnalytics): Bucket[] {
  const grouped = new Map<string, Bucket>();
  for (const f of rows) {
    const value = valueOf(f, key);
    let bucket = grouped.get(value);
    if (!bucket) {
      bucket = { value, name: labelOf(f, key, data), key, totals: { turns: 0, counted: 0 }, rows: [] };
      grouped.set(value, bucket);
    }
    bucket.rows.push(f);
    accumulate(bucket.totals, f);
  }
  return [...grouped.values()].sort((a, b) => (b.totals.total ?? -1) - (a.totals.total ?? -1) || a.name.localeCompare(b.name));
}

export function nextDimension(view: View, filters: Filter[], rows: UsageFact[]): Dimension | undefined {
  const first: Dimension = view === 'Projects' ? 'project' : view === 'Agents' ? 'agent' : view === 'Models' ? 'model' : 'work';
  const order: Dimension[] = [first, 'work', 'task', 'agent', 'session', 'model', 'action'];
  return order.find(k => !filters.some(f => f.key === k) &&
    (k !== 'task' || rows.some(r => r.taskId)) && (k !== 'action' || rows.some(r => r.actionId)));
}

export function readingsForDay(readings: UsageReading[], day: string, zone: string) {
  const local = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  // Provider history is chronological. Search calendar boundaries in the service zone without assuming
  // 24-hour days or formatting every observation on each date change.
  const bound = (inclusive: boolean) => {
    let lo = 0, hi = readings.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const date = local.format(new Date(readings[mid]!.at));
      if (date < day || (inclusive && date === day)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return readings.slice(bound(false), bound(true));
}

/** Compare only consecutive readings of the same allowance. A correction cannot create a negative debit. */
export function quotaChange(readings: UsageReading[]) {
  let resets = 0, pairs = 0, points = 0, high = readings[0]?.usedPercent ?? 0;
  for (let i = 1; i < readings.length; i++) {
    const a = readings[i - 1]!, b = readings[i]!;
    if (!sameWindow(a, b)) { resets++; high = b.usedPercent; continue; }
    if (a.usedPercent > b.usedPercent) continue;
    // Rounding corrections within one window can dip and then recover. Count each increase only once.
    points += Math.max(0, b.usedPercent - high);
    high = Math.max(high, b.usedPercent);
    pairs++;
  }
  return { resets, points: pairs ? points : undefined };
}

export const parts = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;
export const partNames = ['Fresh input', 'Cache reads', 'Cache writes', 'Output'];
export type Prices = { since: string } & Record<typeof parts[number], string>;
export const blankPrices = (): Prices => ({ since: '', input: '', cacheRead: '', cacheWrite: '', output: '' });
export function amount(s: string): number | undefined {
  const n = Number(s);
  return s.trim() && Number.isFinite(n) && n >= 0 && n <= 1e9 ? n : undefined;
}

export function equivalent(rows: UsageFact[], prices: Prices) {
  let priced = 0, tokens = 0, cost = 0;
  for (const r of rows) {
    if (!prices.since || r.day < prices.since || !r.model || r.runtime === 'local' || r.input === undefined || r.output === undefined) continue;
    // Only price reconciled observations. Never add reasoning on top of output.
    if (r.total !== parts.reduce((n, k) => n + (r[k] ?? 0), 0)) continue;
    if (parts.some(k => r[k] && amount(prices[k]) === undefined)) continue;
    cost += parts.reduce((n, k) => n + (r[k] ?? 0) * (amount(prices[k]) ?? 0), 0) / 1e6;
    priced++;
    tokens += r.total;
  }
  return { cost: priced ? cost : undefined, priced, tokens };
}

/** Native files count prompts separately from response usage records. Managed adapters
 * can only count turns with a reading. Neither source proves the number of API calls. */
export function activityCounts(rows: readonly UsageFact[]) {
  let prompts: number | undefined, responses: number | undefined, managed: number | undefined, measured: number | undefined;
  const sessions = new Set<string>(), workers = new Set<string>();
  for (const f of rows) {
    if (f.origin === 'summary') continue;
    if (f.origin === 'external') {
      responses = (responses ?? 0) + f.counted;
    } else if (fromSessions(f.runtime)) {
      prompts = (prompts ?? 0) + f.turns;
      responses = (responses ?? 0) + f.counted;
    } else {
      managed = (managed ?? 0) + f.turns;
      measured = (measured ?? 0) + f.counted;
    }
    if (f.sessionId) {
      const id = valueOf(f, 'session');
      sessions.add(id);
      if (f.worker) workers.add(id);
    }
  }
  return { prompts, responses, managed, measured, sessions: sessions.size || undefined, workers: workers.size || undefined };
}

export function metrics(rows: UsageFact[]): Array<[string, string]> {
  const sum = totals(rows);
  const counts = activityCounts(rows);
  return [
    ['Total tokens', exact(sum.total)],
    ['Input including reported cache', exact(sum.input === undefined ? undefined : sum.input + (sum.cacheRead ?? 0) + (sum.cacheWrite ?? 0))],
    ['Fresh input', exact(sum.input)], ['Cache reads', exact(sum.cacheRead)],
    ['Cache writes', exact(sum.cacheWrite)], ['Output', exact(sum.output)], ['Reported reasoning', exact(sum.reasoning)],
    ['Prompts', exact(counts.prompts)], ['Replies counted', exact(counts.responses)],
    ['Turns by other AI tools', exact(counts.managed)], ['Of those, with a token count', exact(counts.measured)],
    ['Conversations', exact(counts.sessions)], ['Sub-agent conversations', exact(counts.workers)], ['Cache hit rate', percent(cacheRatio(rows))],
  ];
}
