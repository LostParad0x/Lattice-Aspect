import fs from 'node:fs';
import path from 'node:path';
import type { Backend } from '../../shared/unified.js';
import type { LocalRuntime } from '../../shared/local-runtimes.js';
import { TOKEN_FIELDS, TOKEN_KEEP_DAYS, TOKEN_LOCAL_ESTABLISHED, TOKEN_NAMES_ESTABLISHED, TOKEN_RUNTIMES, TOKEN_USAGE_VERSION, dayOf, fromSessions, hasTokens, turnTokens, type TokenDay, type TokenDayRuntime, type TokenNames, type TokenSource, type TokenTurn, type TokenUsageReport, type UsageEvent } from '../../shared/usage-tokens.js';
import { writeJsonAtomic } from '../store.js';
import { localDay } from '../../shared/usage-analytics.js';
import { actionOf, analyticsReport, nativeKey, stampId, type ActionStamp, type Attribution } from './usage-evidence.js';
import { poolHistory, poolOpenCode } from './usage-opencode.js';
import type { SessionRuntime, SessionTokens } from './usage-sessions.js';

/**
 * Token activity (2026-11-19; shared/usage-tokens.ts): each finished managed turn's tokens, added once to a daily roll-up
 * by runtime in data/usage/tokens.json (its own schema version), for the Usage page's Activity section. It keeps the
 * conventions of usage-history.ts: a file of its own written atomically, nothing written while the data folder is
 * read-only, another version not guessed at (it starts again), 90 days kept, and a failure here never affects a turn or
 * anything else (it is logged, and the turn goes on). Counting begins when this shipped; nothing older is reconstructed.
 *
 * Claude Code and Codex are not counted here since 2026-11-20: their own session files are read instead
 * (usage-sessions.ts), every session on the PC with the ones Agentic OS runs, and report() takes their days from there,
 * so a managed Claude or Codex turn is counted once, from its transcript. Only their managed context and independently
 * reported monetary values survive here.
 *
 * The service hands it each usage event of a turn as it comes (observe) and the turn's end (finish, idempotent on the
 * action id). The managed journal keeps only its newest events, so the roll-up is what serves 90 days.
 */

const DAY_MS = 24 * 60 * 60_000;
const MAX_OPEN = 200;
const MAX_EVENTS = 400;
const MAX_ACTIONS = 20_000;
const MAX_SESSIONS = 500;
const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const tokenUsageFile = (dataDir: string) => path.join(dataDir, 'usage', 'tokens.json');

type SessionReader = Pick<SessionTokens, 'days' | 'names' | 'source'> & Partial<Pick<SessionTokens, 'observations' | 'incomplete'>>;
interface FinishedTurn {
  actionId: string; sessionId: string; runtime: Backend; localRuntime?: LocalRuntime; model?: string; endedAt?: number; discard?: boolean;
  nativeId?: string; nativeTurnId?: string; startedAt?: number; projectId?: string; agentId?: string;
  teamId?: string; runId?: string; taskId?: string; swarm?: boolean;
}

interface TokenFile {
  /** Optional in version 1. Native entries link the action, never count tokens. */
  observations: ActionStamp[];
  version: typeof TOKEN_USAGE_VERSION;
  firstDay?: string;
  days: Record<string, Partial<Record<Backend, TokenDayRuntime>>>;
  /** The actions already counted, by day (idempotence). */
  actions: Record<string, string>;
  /** The key names each runtime's real turns carried (names only). */
  names: Partial<Record<Backend, { seenAt: string; keys: string[] }>>;
  /** The same for each local runtime (Strata, Hermes): Local is two runtimes with names of their own. */
  localNames: Partial<Record<LocalRuntime, { seenAt: string; keys: string[] }>>;
  /** Hermes' newest session counters, by session, so its next turn counts the change. */
  counters: Record<string, { at: string; values: Record<string, number> }>;
}

const empty = (): TokenFile => ({ version: TOKEN_USAGE_VERSION, observations: [], days: {}, actions: {}, names: {}, localNames: {}, counters: {} });
const LOCAL_RUNTIMES: readonly LocalRuntime[] = ['strata', 'hermes'];
const isLocal = (v: unknown): v is LocalRuntime => typeof v === 'string' && (LOCAL_RUNTIMES as readonly string[]).includes(v);
const seenOf = (n: unknown): { seenAt: string; keys: string[] } | undefined => {
  const o = n && typeof n === 'object' ? (n as { seenAt?: unknown; keys?: unknown }) : undefined;
  return o && typeof o.seenAt === 'string' && Array.isArray(o.keys) ? { seenAt: o.seenAt, keys: o.keys.filter((k): k is string => typeof k === 'string' && /^[A-Za-z0-9_.]{1,120}$/.test(k)).slice(0, 40) } : undefined;
};
/** The names seen so far with a turn's added (names only, at most 40), and when they were first seen. */
const withKeys = (seen: { seenAt: string; keys: string[] } | undefined, keys: readonly string[], at: string) => ({ seenAt: seen?.seenAt ?? at, keys: [...new Set([...(seen?.keys ?? []), ...keys])].slice(0, 40) });
const isRuntime = (v: unknown): v is Backend => typeof v === 'string' && (TOKEN_RUNTIMES as readonly string[]).includes(v);
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

function bucketOf(v: unknown): TokenDayRuntime | undefined {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
  const turns = count(o?.turns), counted = count(o?.counted);
  if (!o || turns === undefined) return undefined;
  const out: TokenDayRuntime = { turns: Math.round(turns), counted: Math.round(Math.min(counted ?? 0, turns)) };
  for (const f of TOKEN_FIELDS) { const n = count(o[f]); if (n !== undefined) out[f] = n; }
  const local = o.local && typeof o.local === 'object' ? (o.local as Record<string, unknown>) : undefined;
  if (local) for (const [k, n] of Object.entries(local)) { const c = count(n); if (isLocal(k) && c !== undefined) (out.local ??= {})[k] = Math.round(c); }
  return out;
}

export class TokenUsage {
  private readonly file: string;
  private readonly now: () => number;
  private readonly readOnly: () => boolean;
  private data: TokenFile;
  private readonly open = new Map<string, UsageEvent[]>();

  private readonly sessions?: SessionReader;

  constructor(dataDir: string, opts: { now?: () => number; readOnly?: () => boolean; sessions?: SessionReader } = {}) {
    this.file = tokenUsageFile(dataDir);
    this.now = opts.now ?? Date.now;
    this.readOnly = opts.readOnly ?? (() => false);
    this.sessions = opts.sessions;
    this.data = this.load();
  }

  private load(): TokenFile {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<TokenFile>;
      // another version is not guessed at: the roll-up starts again (it is a convenience; nothing else reads it)
      if (v?.version !== TOKEN_USAGE_VERSION || !v.days || typeof v.days !== 'object') return empty();
      const out = empty();
      for (const [day, rs] of Object.entries(v.days)) {
        if (!DAY_RE.test(day) || !rs || typeof rs !== 'object') continue;
        const kept: Partial<Record<Backend, TokenDayRuntime>> = {};
        for (const [r, b] of Object.entries(rs)) { const bucket = bucketOf(b); if (isRuntime(r) && bucket) kept[r] = bucket; }
        if (Object.keys(kept).length) out.days[day] = kept;
      }
      for (const [id, day] of Object.entries(v.actions ?? {})) if (ID_RE.test(id) && typeof day === 'string' && DAY_RE.test(day)) out.actions[id] = day;
      for (const [r, n] of Object.entries(v.names ?? {})) { const seen = seenOf(n); if (isRuntime(r) && seen) out.names[r] = seen; }
      for (const [r, n] of Object.entries(v.localNames ?? {})) { const seen = seenOf(n); if (isLocal(r) && seen) out.localNames[r] = seen; }
      for (const [s, c] of Object.entries(v.counters ?? {})) {
        if (!ID_RE.test(s) || !c || typeof c.at !== 'string' || !c.values || typeof c.values !== 'object') continue;
        const values: Record<string, number> = {};
        for (const [k, n] of Object.entries(c.values)) if (/^[A-Za-z_]{1,40}$/.test(k) && count(n) !== undefined) values[k] = n as number;
        out.counters[s] = { at: c.at, values };
      }
      if (Array.isArray(v.observations)) {
        const seen = new Set<string>();
        for (const raw of v.observations.slice(-MAX_ACTIONS)) {
          const row = actionOf(raw);
          if (row?.actionId && out.actions[row.actionId] === row.day && !seen.has(row.actionId)) {
            out.observations.push(row);
            seen.add(row.actionId);
          }
        }
      }
      if (typeof v.firstDay === 'string' && DAY_RE.test(v.firstDay)) out.firstDay = v.firstDay;
      return out;
    } catch {
      return empty();
    }
  }

  private save(): void {
    if (this.readOnly()) return;
    try { writeJsonAtomic(this.file, this.data); }
    catch (err) { console.error('[agentic-os] token activity could not be saved:', (err as Error).message); }
  }

  /** Drops days, counted actions and counters older than 90 days, and what is beyond the caps. */
  private prune(now: number): void {
    const cutoff = localDay(now, 1 - TOKEN_KEEP_DAYS);
    for (const day of Object.keys(this.data.days)) if (day < cutoff) delete this.data.days[day];
    const actions = Object.entries(this.data.actions).filter(([, day]) => day >= cutoff).sort((a, b) => b[1].localeCompare(a[1])).slice(0, MAX_ACTIONS);
    this.data.actions = Object.fromEntries(actions);
    this.data.observations = this.data.observations.filter(r => this.data.actions[r.actionId!] === r.day);
    const since = new Date(now - TOKEN_KEEP_DAYS * DAY_MS).toISOString();
    const counters = Object.entries(this.data.counters).filter(([, c]) => c.at >= since).sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, MAX_SESSIONS);
    this.data.counters = Object.fromEntries(counters);
  }

  /** One usage event of a turn still running. Never throws. */
  observe(actionId: string, event: UsageEvent): void {
    try {
      if (!ID_RE.test(actionId)) return;
      let list = this.open.get(actionId);
      if (!list) {
        // the oldest turn still open goes first beyond the limit (one that never finished)
        if (this.open.size >= MAX_OPEN) this.open.delete(this.open.keys().next().value!);
        this.open.set(actionId, (list = []));
      }
      if (list.length < MAX_EVENTS) list.push({ text: String(event.text ?? '').slice(0, 120), ...(event.detail && typeof event.detail === 'object' ? { detail: event.detail } : {}) });
      else list[list.length - 1] = { text: String(event.text ?? '').slice(0, 120), ...(event.detail ? { detail: event.detail } : {}) };
    } catch { /* counting never affects a turn */ }
  }

  /**
   * A turn ended: its tokens normalised by its runtime's normaliser and added once to its day. Counted again for the same
   * action: nothing changes. Returns the record when it counted, for the tests. Never throws.
   */
  finish(turn: FinishedTurn): TokenTurn | undefined {
    const events = this.open.get(turn.actionId) ?? [];
    this.open.delete(turn.actionId);
    // a turn whose input never went is no turn: what it held is dropped and nothing is counted
    if (turn.discard) return undefined;
    try {
      if (!ID_RE.test(turn.actionId) || !isRuntime(turn.runtime) || this.data.actions[turn.actionId]) return undefined;
      const at = Math.min(turn.endedAt ?? this.now(), this.now()), day = dayOf(at);
      const hermes = turn.runtime === 'local' && turn.localRuntime === 'hermes';
      const previous = hermes && ID_RE.test(turn.sessionId) ? this.data.counters[turn.sessionId]?.values : undefined;
      const t = turnTokens(turn.runtime, turn.localRuntime, events, previous);
      const native = fromSessions(turn.runtime);
      const counts = native ? { reportedCostUsd: t?.counts.reportedCostUsd } : t?.counts ?? {};
      // The same atomic replacement commits the action fence, context, counter baseline and totals.
      const stamp = actionOf({
        day, end: at, start: turn.startedAt, runtime: turn.runtime, localRuntime: turn.localRuntime,
        projectId: turn.projectId, agentId: turn.agentId, sessionId: turn.sessionId, model: turn.model,
        actionId: turn.actionId, teamId: turn.teamId, runId: turn.runId, taskId: turn.taskId, swarm: turn.swarm,
        native: turn.nativeId && nativeKey(turn.runtime, turn.nativeId), turn: turn.nativeTurnId && stampId(turn.nativeTurnId),
        turns: native ? 0 : 1, counted: !native && hasTokens(counts) ? 1 : 0, ...counts,
      });
      if (stamp) this.data.observations.push(stamp);
      if (native) {
        this.data.actions[turn.actionId] = day;
        this.prune(this.now());
        this.save();
        return undefined;
      }
      const bucket = (this.data.days[day] ??= {})[turn.runtime] ??= { turns: 0, counted: 0 };
      bucket.turns += 1;
      if (turn.runtime === 'local' && turn.localRuntime) (bucket.local ??= {})[turn.localRuntime] = (bucket.local[turn.localRuntime] ?? 0) + 1;
      if (hasTokens(counts)) {
        bucket.counted += 1;
        for (const f of TOKEN_FIELDS) if (counts[f] !== undefined) bucket[f] = Math.round(((bucket[f] ?? 0) + counts[f]!) * 1e6) / 1e6;
      }
      if (hermes && t?.counters && ID_RE.test(turn.sessionId)) this.data.counters[turn.sessionId] = { at: new Date(at).toISOString(), values: t.counters };
      // the names a real turn's usage carried (names only), for "not yet seen"
      if (t?.keys.length) {
        const stamp = new Date(at).toISOString();
        this.data.names[turn.runtime] = withKeys(this.data.names[turn.runtime], t.keys, stamp);
        if (turn.runtime === 'local' && turn.localRuntime) this.data.localNames[turn.localRuntime] = withKeys(this.data.localNames[turn.localRuntime], t.keys, stamp);
      }
      this.data.actions[turn.actionId] = day;
      if (!this.data.firstDay || day < this.data.firstDay) this.data.firstDay = day;
      this.prune(this.now());
      this.save();
      return { actionId: turn.actionId, sessionId: turn.sessionId, runtime: turn.runtime, ...(turn.localRuntime ? { localRuntime: turn.localRuntime } : {}), ...(turn.model ? { model: turn.model } : {}), endedAt: new Date(at).toISOString(), keys: t?.keys ?? [], ...counts };
    } catch (err) {
      console.error('[agentic-os] token activity could not count a turn:', (err as Error).message);
      return undefined;
    }
  }

  analytics(source: Attribution = { projects: [] }, external?: Awaited<ReturnType<SessionTokens['openCode']>>, agy?: Awaited<ReturnType<SessionTokens['antigravity']>>) {
    const data = analyticsReport(this.report(90), this.data.observations, this.sessions?.observations?.() ?? [], source, this.sessions?.incomplete?.());
    if (external) poolOpenCode(data, external, source, this.data.observations);
    if (agy) poolHistory(data, agy, source, this.data.observations, 'antigravity');
    return data;
  }

  /**
   * The route's report: the days of the last `days` days that have counts, what is known of each runtime's names, and where
   * each runtime's counts come from. Claude's and Codex's days are the session files' (a count kept here for them by an
   * older build is left out, never added to theirs).
   */
  report(days: number, now = this.now()): TokenUsageReport {
    const span = [7, 30, 90].includes(days) ? days : 30;
    const from = localDay(now, 1 - span), to = dayOf(now);
    const byDay = new Map<string, Partial<Record<Backend, TokenDayRuntime>>>();
    for (const [d, runtimes] of Object.entries(this.data.days)) {
      if (d < from || d > to) continue;
      const kept = Object.fromEntries(Object.entries(runtimes).filter(([r]) => !fromSessions(r as Backend))) as Partial<Record<Backend, TokenDayRuntime>>;
      if (Object.keys(kept).length) byDay.set(d, kept);
    }
    if (this.sessions) for (const [d, runtimes] of this.sessions.days(from, to)) byDay.set(d, { ...byDay.get(d), ...runtimes });
    // in the app's order of runtimes within each day
    const rows: TokenDay[] = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, runtimes]) => ({ day, runtimes: Object.fromEntries(TOKEN_RUNTIMES.filter((r) => runtimes[r]).map((r) => [r, runtimes[r]!])) }));
    const sessionNames = this.sessions?.names() ?? {};
    const names = Object.fromEntries(TOKEN_RUNTIMES.map((r): [Backend, TokenNames] => {
      const seen = fromSessions(r) ? sessionNames[r as SessionRuntime] : this.data.names[r];
      // Local is two runtimes: each with its own names, so Hermes' unseen ones are not hidden behind Strata's established ones
      const parts = r === 'local' ? Object.fromEntries(LOCAL_RUNTIMES.map((l): [LocalRuntime, TokenNames] => { const s = this.data.localNames[l]; return [l, { established: TOKEN_LOCAL_ESTABLISHED.has(l), ...(s ? { seenAt: s.seenAt } : {}), keys: s?.keys ?? [] }]; })) : undefined;
      return [r, { established: TOKEN_NAMES_ESTABLISHED.has(r), ...(seen ? { seenAt: seen.seenAt } : {}), keys: seen?.keys ?? [], ...(parts ? { parts } : {}) }];
    })) as Record<Backend, TokenNames>;
    const sources = Object.fromEntries(TOKEN_RUNTIMES.map((r): [Backend, TokenSource] => [r, fromSessions(r) ? (this.sessions?.source(r as SessionRuntime) ?? { kind: 'sessions' }) : { kind: 'managed', ...(this.data.firstDay ? { since: this.data.firstDay } : {}) }])) as Record<Backend, TokenSource>;
    return { schemaVersion: TOKEN_USAGE_VERSION, checkedAt: new Date(now).toISOString(), days: span, ...(this.data.firstDay ? { firstDay: this.data.firstDay } : {}), rows, names, sources };
  }
}
