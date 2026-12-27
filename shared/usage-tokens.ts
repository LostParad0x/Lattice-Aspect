import type { Backend } from './unified.js';
import type { LocalRuntime } from './local-runtimes.js';

/**
 * Token activity (2026-11-19): what each finished managed turn counted in tokens, as its runtime reported them, and the
 * daily roll-up the Usage page's Activity section reads (server/platform/usage-tokens.ts, data/usage/tokens.json). Counts
 * only: no price is estimated and nothing here is set against an allowance. A cost is kept only when the runtime itself
 * reported one, and is shown as its own report. A figure a runtime did not report stays absent, never 0.
 *
 * Since 2026-11-20 Claude Code and Codex are counted from their own session files instead (every session on the PC, the
 * ones Agentic OS runs included; server/platform/usage-sessions.ts), so their managed turns are no longer counted here and
 * nothing is counted twice. The normalisers below for the two stay for their managed events' shape.
 *
 * Every runtime reports usage as an event whose detail is the provider's own object (the adapters in
 * server/agents/managed/). One pure normaliser per runtime turns a turn's usage events into one record:
 * - Claude: the turn's result `usage` (Anthropic's names: input_tokens, cache_read_input_tokens,
 *   cache_creation_input_tokens, output_tokens) and its `total_cost_usd`; input there excludes the cache.
 * - Codex: `thread/tokenUsage/updated`, which may come several times a turn. Its `tokenUsage` carries `total` (cumulative)
 *   and `last` (the newest model call). The turn's count is the newest `total` less what the first report's `total` held
 *   before its own `last` call, which is right whether `total` runs for the turn or for the whole thread.
 * - Antigravity: the turn's `result.usage` when it came; otherwise the newest step's (step and result are never added).
 * - Grok and Cursor: the prompt's or result's `usage`, the newest of the turn.
 * - Local: Strata sums every model call of the turn (OpenAI's names); Hermes reports session counters, so its turn is the
 *   change since the session's previous report.
 * Where a runtime's real field names are not established by its adapter's code or a published protocol shape, the plainly
 * named keys are accepted (inputTokens, input_tokens, cachedReadTokens, ...), and the roll-up keeps which key names (names
 * only) each runtime's real turns carried, so the page can say which runtimes have not yet shown theirs.
 */

export const TOKEN_USAGE_VERSION = 1;
export const TOKEN_KEEP_DAYS = 90;
export const TOKEN_RANGES = [7, 30, 90] as const;
export type TokenRange = (typeof TOKEN_RANGES)[number];
export const TOKEN_RUNTIMES: readonly Backend[] = ['claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local'];

/** The counted parts of one turn; absent means not reported. input is what was read fresh (without the cache). */
export interface TokenCounts {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
  reasoning?: number;
  total?: number;
  /** A cost the runtime itself reported, in US dollars; never estimated here. */
  reportedCostUsd?: number;
}
export const TOKEN_FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'total', 'reportedCostUsd'] as const;
export type TokenField = (typeof TOKEN_FIELDS)[number];

/** One finished turn's tokens. */
export interface TokenTurn extends TokenCounts {
  actionId: string;
  sessionId: string;
  runtime: Backend;
  localRuntime?: LocalRuntime;
  model?: string;
  endedAt: string;
  /** The key names the turn's usage carried (names only), for "not yet seen". */
  keys: string[];
}

/** One runtime's sums for one day: turns always; each part only when at least one turn reported it. */
export interface TokenDayRuntime extends TokenCounts {
  /** Turns run through Agentic OS; for Claude Code and Codex (read from their session files), the prompts the person sent. */
  turns: number;
  /** Turns that reported any token figure at all; for Claude Code and Codex, the model responses counted. */
  counted: number;
  /** Local only: its turns by local runtime (Strata, Hermes), so the page can name the one whose field names are unseen. */
  local?: Partial<Record<LocalRuntime, number>>;
}

export interface TokenDay {
  /** YYYY-MM-DD in this PC's time zone. */
  day: string;
  runtimes: Partial<Record<Backend, TokenDayRuntime>>;
}

/** What the page is told about one runtime's field names. */
export interface TokenNames {
  /** Its names rest on its adapter's code or a published protocol shape. */
  established: boolean;
  /** When a real turn of it first carried usage, and the key names it carried (names only). */
  seenAt?: string;
  keys: string[];
  /** Local only: the same for each local runtime, which are two runtimes with names of their own. */
  parts?: Partial<Record<LocalRuntime, TokenNames>>;
}

/**
 * Where a runtime's counts come from (2026-11-20). 'sessions': Claude Code's and Codex's own session files on this PC,
 * every session included (the ones Agentic OS runs too), read incrementally (server/platform/usage-sessions.ts); turns
 * there are the prompts the person sent. 'managed': the turns run through Agentic OS, from each turn's usage events.
 */
export type TokenSourceKind = 'sessions' | 'managed';
export interface TokenSource {
  kind: TokenSourceKind;
  /** sessions: the oldest day the session files read so far hold counts for; managed: the first day a turn was counted. */
  since?: string;
  /** sessions: what is still to be read (the first reading of the last 90 days, or a long gap): files and bytes. */
  reading?: { files: number; bytes: number };
}
/** The runtimes counted from their own session files; for them nothing is counted from managed turns (never twice). */
export const TOKEN_SESSION_RUNTIMES: readonly Backend[] = ['claude', 'codex'];
export const fromSessions = (r: Backend): boolean => (TOKEN_SESSION_RUNTIMES as readonly string[]).includes(r);

/** GET /api/platform/usage/tokens?days=: the days of the range that have counts, read-only. */
export interface TokenUsageReport {
  schemaVersion: number;
  checkedAt: string;
  days: number;
  /** The first day a turn run through Agentic OS was counted (for the runtimes without session files); absent before one. */
  firstDay?: string;
  rows: TokenDay[];
  names: Record<Backend, TokenNames>;
  /** Where each runtime's counts come from, and since when (absent from a report of an older service). */
  sources?: Record<Backend, TokenSource>;
}

/** The runtimes whose usage field names rest on their adapter's code or a published protocol shape: Claude (Anthropic's
 * names, read in claude.ts) and Local's Strata (OpenAI's chat completion usage, read in local.ts). */
export const TOKEN_NAMES_ESTABLISHED: ReadonlySet<Backend> = new Set<Backend>(['claude', 'local']);
/** Within Local, only Strata's names are established; Hermes' rest on its test stand-in until a real turn shows them. */
export const TOKEN_LOCAL_ESTABLISHED: ReadonlySet<LocalRuntime> = new Set<LocalRuntime>(['strata']);
export const LOCAL_RUNTIME_NAMES: Record<LocalRuntime, string> = { strata: 'Strata', hermes: 'Hermes' };

// ------------------------------------------------------------------ normalisers

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
const money = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 1e6) / 1e6 : undefined);
const first = (o: Obj | undefined, names: readonly string[]): number | undefined => {
  if (!o) return undefined;
  for (const n of names) { const v = count(o[n]); if (v !== undefined) return v; }
  return undefined;
};
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,60}$/;
/** The key names of a usage object (names only), nested ones as "parent.child", at most 40. */
export function keyNames(v: unknown, prefix = '', depth = 0, out: string[] = []): string[] {
  const o = obj(v);
  if (!o) return out;
  for (const k of Object.keys(o)) {
    if (!KEY_RE.test(k) || out.length >= 40) continue;
    const name = prefix ? `${prefix}.${k}` : k;
    if (obj(o[k]) && depth < 2) keyNames(o[k], name, depth + 1, out);
    else out.push(name);
  }
  return out;
}

const INPUT = ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens'];
const CACHE_READ = ['cachedReadTokens', 'cacheReadTokens', 'cache_read_tokens', 'cacheReadInputTokens', 'cache_read_input_tokens', 'cachedInputTokens', 'cached_input_tokens', 'cachedTokens', 'cached_tokens'];
const CACHE_WRITE = ['cachedWriteTokens', 'cacheWriteTokens', 'cache_write_tokens', 'cacheWriteInputTokens', 'cache_write_input_tokens', 'cacheCreationInputTokens', 'cache_creation_input_tokens'];
const OUTPUT = ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens'];
const REASONING = ['reasoningTokens', 'reasoning_tokens', 'thoughtTokens', 'thought_tokens', 'reasoningOutputTokens', 'reasoning_output_tokens'];
const TOTAL = ['totalTokens', 'total_tokens'];

/** The raw parts of a usage object under the plainly named keys (nested OpenAI details included), input as reported. */
function rawParts(o: Obj | undefined): { input?: number; cacheRead?: number; cacheWrite?: number; output?: number; reasoning?: number; total?: number } {
  if (!o) return {};
  const promptDetails = obj(o.prompt_tokens_details) ?? obj(o.input_tokens_details), outDetails = obj(o.completion_tokens_details) ?? obj(o.output_tokens_details);
  const p = { input: first(o, INPUT), cacheRead: first(o, CACHE_READ) ?? first(promptDetails, ['cached_tokens', 'cachedTokens']), cacheWrite: first(o, CACHE_WRITE), output: first(o, OUTPUT), reasoning: first(o, REASONING) ?? first(outDetails, ['reasoning_tokens', 'reasoningTokens']), total: first(o, TOTAL) };
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined));
}

const anyCount = (c: TokenCounts) => TOKEN_FIELDS.some((f) => c[f] !== undefined);
const clean = (c: TokenCounts): TokenCounts => Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)) as TokenCounts;

/**
 * The reported parts as counts, input read fresh. inclusive: the provider's input counts the cached part too (OpenAI's
 * and the Agent Client Protocol's way), so the cache is taken out of it; 'guess': inclusive when the reported total is
 * input plus output and the cache fits inside the input, otherwise as reported (Anthropic's way).
 */
function asCounts(p: ReturnType<typeof rawParts>, inclusive: boolean | 'guess'): TokenCounts {
  const sumIO = (p.input ?? 0) + (p.output ?? 0);
  const inc = inclusive === 'guess' ? p.total !== undefined && p.input !== undefined && p.output !== undefined && p.total === sumIO && (p.cacheRead ?? 0) <= p.input : inclusive;
  const input = p.input === undefined ? undefined : inc && p.cacheRead !== undefined ? Math.max(0, p.input - p.cacheRead) : p.input;
  const parts = [input, p.cacheRead, p.cacheWrite, p.output];
  const total = p.total ?? (parts.some((x) => x !== undefined) ? parts.reduce<number>((s, x) => s + (x ?? 0), 0) : undefined);
  return clean({ input, cacheRead: p.cacheRead, cacheWrite: p.cacheWrite, output: p.output, reasoning: p.reasoning, total });
}

const add = (a: TokenCounts, b: TokenCounts): TokenCounts => {
  const out: TokenCounts = { ...a };
  for (const f of TOKEN_FIELDS) if (b[f] !== undefined) out[f] = (out[f] ?? 0) + b[f]!;
  return out;
};

/** One usage event as the service sees it: its text (which adapter part sent it) and the provider's own object. */
export interface UsageEvent { text: string; detail?: Record<string, unknown> }
export interface TurnTokens { counts: TokenCounts; keys: string[] }

/** Claude: the newest turn result (`usage` beside `reportedCostUsd`); its rate-limit reports carry no `usage` and are left. */
export function claudeTokens(events: readonly UsageEvent[]): TurnTokens | undefined {
  const last = [...events].reverse().find((e) => obj(e.detail?.usage) !== undefined);
  if (!last) return undefined;
  const u = obj(last.detail!.usage)!;
  const counts = clean({ ...asCounts({ input: count(u.input_tokens), cacheRead: count(u.cache_read_input_tokens), cacheWrite: count(u.cache_creation_input_tokens), output: count(u.output_tokens) }, false), reportedCostUsd: money(last.detail!.reportedCostUsd) });
  return { counts, keys: keyNames(u, 'usage') };
}

/** Codex: the turn's tokenUsage reports (its rate-limit reports are left), as described in this file's header. */
export function codexTokens(events: readonly UsageEvent[]): TurnTokens | undefined {
  // the report's tokenUsage; a detail that is the usage itself (total and last at its top) is taken as it is
  const reports = events.map((e) => obj(e.detail?.tokenUsage) ?? (obj(e.detail?.total) || obj(e.detail?.last) ? e.detail : undefined)).filter((u): u is Obj => !!u);
  if (!reports.length) return undefined;
  const firstR = reports[0]!, lastR = reports[reports.length - 1]!;
  const total = (u: Obj) => rawParts(obj(u.total) ?? obj(u.total_token_usage) ?? obj(u.totalTokenUsage));
  const lastCall = (u: Obj) => rawParts(obj(u.last) ?? obj(u.last_token_usage) ?? obj(u.lastTokenUsage));
  const end = total(lastR), start = total(firstR), startCall = lastCall(firstR);
  const keys = keyNames(lastR, 'tokenUsage');
  if (!Object.keys(end).length) {
    // no cumulative figure: the newest call's own
    const call = lastCall(lastR);
    return Object.keys(call).length ? { counts: asCounts(call, true), keys } : { counts: {}, keys };
  }
  const delta: ReturnType<typeof rawParts> = {};
  for (const k of ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'total'] as const) {
    if (end[k] === undefined) continue;
    // what the first report's total held before its own newest call (0 when the total runs for the turn alone)
    const before = start[k] !== undefined && startCall[k] !== undefined ? Math.max(0, start[k]! - startCall[k]!) : 0;
    delta[k] = Math.max(0, end[k]! - before);
  }
  return { counts: asCounts(delta, true), keys };
}

/** Plainly named keys, the newest report of the turn (Grok's prompt result, Cursor's result). */
export function newestTokens(events: readonly UsageEvent[]): TurnTokens | undefined {
  const last = [...events].reverse().find((e) => Object.keys(rawParts(e.detail)).length > 0) ?? events[events.length - 1];
  if (!last) return undefined;
  const counts = clean({ ...asCounts(rawParts(last.detail), 'guess'), reportedCostUsd: money(last.detail?.cost_usd ?? last.detail?.costUsd ?? last.detail?.total_cost_usd) });
  return { counts, keys: keyNames(last.detail) };
}

/** Antigravity: the turn's result usage when it came, else the newest step's; never both. */
export function antigravityTokens(events: readonly UsageEvent[]): TurnTokens | undefined {
  const result = events.filter((e) => /\(turn result\)$/.test(e.text));
  return newestTokens(result.length ? result : events);
}

/** Strata: every model call of the turn added up (OpenAI's names; its prompt counts the cached part). */
export function strataTokens(events: readonly UsageEvent[]): TurnTokens | undefined {
  if (!events.length) return undefined;
  let counts: TokenCounts = {};
  const keys = new Set<string>();
  for (const e of events) { counts = add(counts, asCounts(rawParts(e.detail), true)); for (const k of keyNames(e.detail)) keys.add(k); }
  return { counts: clean(counts), keys: [...keys].slice(0, 40) };
}

/** Hermes: its session counters; the turn is the change since the session's previous counters (none: the counters as they
 * are, a new session's). A counter that went down means the session started again: its own figure stands. */
export function hermesTokens(events: readonly UsageEvent[], previous?: Record<string, number>): TurnTokens & { counters?: Record<string, number> } | undefined {
  const last = [...events].reverse().find((e) => obj(e.detail));
  if (!last) return undefined;
  const now: Record<string, number> = {};
  for (const [k, v] of Object.entries(last.detail!)) { const n = count(v); if (n !== undefined && KEY_RE.test(k)) now[k] = n; }
  const change: Record<string, number> = {};
  for (const [k, v] of Object.entries(now)) change[k] = previous?.[k] !== undefined && v >= previous[k]! ? v - previous[k]! : v;
  return { counts: asCounts(rawParts(change), 'guess'), keys: keyNames(last.detail), counters: now };
}

/** One runtime's turn from its usage events; undefined when the turn reported no usage at all. */
/**
 * The text of a usage event from a v2 (provider v3) turn (2026-12-10). Its detail is the driver's one shape for every
 * runtime (inputTokens, outputTokens, totalTokens, cachedTokens, cacheWriteTokens, costUsd), not the runtime's own
 * report that the v1 readers below take apart, so it is read as the newest report of the turn, except Local · Strata's:
 * its driver reports each model call of a multi-step turn on its own, so those are added up (Nebula's review, 2026-12-10).
 */
export const V3_USAGE_TEXT = 'Provider usage (v3)';

export function turnTokens(runtime: Backend, localRuntime: LocalRuntime | undefined, events: readonly UsageEvent[], previousCounters?: Record<string, number>): (TurnTokens & { counters?: Record<string, number> }) | undefined {
  if (!events.length) return undefined;
  const v3 = events.filter((e) => e.text === V3_USAGE_TEXT);
  if (v3.length) return runtime === 'local' && localRuntime === 'strata' ? strataTokens(v3) : newestTokens(v3);
  switch (runtime) {
    case 'claude': return claudeTokens(events);
    case 'codex': return codexTokens(events);
    case 'antigravity': return antigravityTokens(events);
    case 'grok': case 'cursor': case 'opencode': return newestTokens(events);
    case 'local': return localRuntime === 'hermes' ? hermesTokens(events, previousCounters) : strataTokens(events);
  }
}

export const hasTokens = (c: TokenCounts | undefined): boolean => !!c && anyCount(c);

/** "YYYY-MM-DD" of a time in this machine's time zone. */
export function dayOf(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
