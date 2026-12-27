import { byDay, calendar, type UsageAnalytics, type UsageFact } from '@shared/usage-analytics';
import { TOKEN_KEEP_DAYS } from '@shared/usage-tokens';

export interface ImportResult { facts: UsageFact[]; ignored: number; replaced: number }
export const importLimit = 16 * 1024 * 1024;

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1e12;
}

function source(value: unknown): Pick<UsageFact, 'runtime' | 'localRuntime'> | undefined {
  switch (value) {
    case 'claude': case 'codex': case 'opencode': case 'antigravity': case 'grok': return { runtime: value };
    case 'hermes': case 'strata': return { runtime: 'local', localRuntime: value };
  }
}

/** Only aggregate JSON lines. Identifiers, titles, cost estimates, session counters and file
 * paths never enter state. The last revision of each provider/model/hour wins, including zero. */
export function parseSummary(text: string, zone: string): ImportResult {
  if (text.length > importLimit) throw new Error('The summary is too large.');
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' });
  const unique = new Map<string, UsageFact>();
  let ignored = 0, replaced = 0, lines = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (++lines > 50000) throw new Error('Choose a summary with at most 50,000 rows.');
    if (line.length > 4096) { ignored++; continue; }
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { ignored++; continue; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { ignored++; continue; }
    const r = raw as Record<string, unknown>;
    const channel = source(r.source), model = r.model, hour = r.hour_start;
    const input = r.input_tokens, output = r.output_tokens, cacheRead = r.cached_input_tokens,
      cacheWrite = r.cache_creation_input_tokens, reasoning = r.reasoning_output_tokens, total = r.total_tokens;
    if (!channel || typeof model !== 'string' || !/^[\w][\w.+:/-]{0,139}(?:\[1m\])?$/i.test(model) || /:\/|\.\./.test(model) ||
        typeof hour !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(hour) ||
        !Number.isFinite(Date.parse(hour)) || !count(input) || !count(output) || !count(total) ||
        !count(cacheRead) || !count(cacheWrite) || !count(reasoning)) { ignored++; continue; }
    const parts = input + output + cacheRead + cacheWrite;
    // Some exports break reasoning out of output. Fold it in once, only when the total proves it.
    if (total !== parts && total !== parts + reasoning) { ignored++; continue; }
    const at = Date.parse(hour);
    const iso = hour.slice(0, 10);
    if (new Date(iso + 'T00:00:00Z').toISOString().slice(0, 10) !== iso || Number(hour.slice(11, 13)) > 23 ||
        (total === parts && reasoning > output)) { ignored++; continue; }
    const loc = Object.fromEntries(formatter.formatToParts(at).map(p => [p.type, p.value]));
    const key = JSON.stringify([r.source, model, at]);
    if (unique.has(key)) replaced++;
    unique.set(key, { ...channel, model, origin: 'summary', day: [loc.year, loc.month, loc.day].join('-'), hour: Number(loc.hour),
      turns: 0, counted: 0, input, cacheRead, cacheWrite, output: total - input - cacheRead - cacheWrite, reasoning, total });
  }
  return { facts: [...unique.values()], ignored, replaced };
}

const bucket = (f: UsageFact) => f.day + ':' + (f.localRuntime ?? f.runtime);

/** Daily native coverage has priority. Summary records have no response ids, so
 * never add partial days from the same tool to a direct or managed reading. */
export function combine(data: UsageAnalytics, extra: ImportResult | undefined) {
  if (!extra) return { data, added: 0, excluded: 0 };
  const days = new Set(calendar(data.today, TOKEN_KEEP_DAYS));
  const covered = new Set(data.facts.map(bucket));
  const additions = extra.facts.filter(f => days.has(f.day) && !covered.has(bucket(f)) &&
    !(f.runtime === 'local' && covered.has(f.day + ':local')) &&
    !(data.report.sources?.[f.runtime]?.reading));
  const facts = data.facts.concat(additions);
  const merged = { ...data, facts, report: { ...data.report, rows: byDay(facts) } };
  return { data: additions.length ? merged : data, added: additions.length, excluded: extra.facts.length - additions.length };
}
