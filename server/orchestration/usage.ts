import fs from 'node:fs';
import path from 'node:path';
import type { AgentProvider, AgentTurn } from '../../shared/types.js';
import type { ProviderUsage, UsageReport, UsageWindow, SlotView } from '../../shared/orchestration.js';
import { CLAUDE_WINDOW } from '../../shared/limits.js';
import { codexCredits, codexStopped, covered, type UsageCredits } from '../../shared/usage-credits.js';
import { listCodexFiles, readWindowBefore, type FileFacts } from '../agents/transcripts.js';

/**
 * Usage and reset visibility, only from what the providers already write or say to Agentic OS:
 *  - Codex records its own rate-limit state in each rollout (event_msg token_count → rate_limits) and in daemon
 *    notifications (account/rateLimits/updated) on a connection Agentic OS already holds.
 *  - Claude Code reports a rate_limit_event in the stream-json output of turns Agentic OS runs, and records quotaLimits
 *    on a rate-limit error in a transcript.
 *  - Claude Code pipes its documented rate_limits to a status-line command; scripts/claude-statusline.mjs keeps them in
 *    data/usage/claude-statusline.json once the owner has pasted its statusLine entry into his own Claude settings (P4,
 *    2026-11-05). Agentic OS only reads that file; it never edits his settings.
 * Nothing here opens a credential or key file, refreshes a token or calls a private endpoint (Orgtree's Claude reader
 * does both, engine/backend/orgtree/limits.py and subproxy.py, and was excluded; see docs/ORGTREE-INTEGRATION.md).
 * Reported values are shown as the provider gave them, with their source and time. Local token or cost counts are a
 * different quantity and never turned into "remaining" capacity; no prices are hard-coded.
 */

const HOUR = 60 * 60 * 1000;
/** A reading older than this is shown as stale. Limits move; an old reading is history, not state. */
export const STALE_MS = 6 * HOUR;
const TAIL = 192 * 1024;

function windowName(minutes: number | undefined): string {
  if (!minutes) return 'window';
  if (minutes === 300) return '5-hour window';
  if (minutes === 10080) return 'weekly window';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day window`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour window`;
  return `${minutes}-minute window`;
}

/** Which allowance a window is, from its length as the provider reported it. */
function kindOf(minutes: number | undefined): UsageWindow['kind'] {
  return minutes === 300 ? 'five-hour' : minutes === 10080 ? 'weekly' : 'other';
}

function epochIso(v: unknown): string | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined;
  return new Date(v < 1e12 ? v * 1000 : v).toISOString();
}

/** One Codex rate_limits object → windows, as reported, and the account's credits. A window used up while the account has
 * credits and Codex reports no stop is one they pay past (on the owner’s account, 2026-12-23: the week at 100%, has_credits, and
 * every turn served). */
export function codexWindows(rl: any): { windows: UsageWindow[]; credits?: UsageCredits; notes: string[] } {
  const credits = codexCredits(rl), pays = !!credits && !codexStopped(rl);
  const windows: UsageWindow[] = [];
  const notes: string[] = [];
  for (const [name, w] of [['primary', rl?.primary], ['secondary', rl?.secondary]] as const) {
    if (!w || typeof w !== 'object') continue;
    const minutes = typeof w.window_minutes === 'number' ? w.window_minutes : typeof w.windowDurationMins === 'number' ? w.windowDurationMins : undefined;
    const used = typeof w.used_percent === 'number' ? w.used_percent : typeof w.usedPercent === 'number' ? w.usedPercent : undefined;
    windows.push({ name: `${windowName(minutes)} (${name})`, ...(used !== undefined ? { usedPercent: used } : {}), ...(minutes ? { windowMinutes: minutes, kind: kindOf(minutes) } : {}), ...(epochIso(w.resets_at ?? w.resetsAt) ? { resetsAt: epochIso(w.resets_at ?? w.resetsAt)! } : {}), ...(pays && used !== undefined && used >= 100 ? { overage: true } : {}) });
  }
  const plan = rl?.plan_type ?? rl?.planType;
  if (typeof plan === 'string' && /^[a-z0-9_-]{1,30}$/i.test(plan)) notes.push(`Plan reported by Codex: ${plan}.`);
  const reached = rl?.rate_limit_reached_type ?? rl?.rateLimitReachedType;
  if (typeof reached === 'string' && reached) notes.push(`Codex reports a limit reached: ${reached.slice(0, 40)}.`);
  return { windows, ...(credits ? { credits } : {}), notes };
}

let codexCache: { key: string; value?: { at: string; rl: any; file: string } } | undefined;

/** The newest rate-limit state any recent Codex rollout recorded (newest 40 rollouts, the end of each only). */
export function newestCodexRateLimits(codexSessions: string): { at: string; rl: any; file: string } | undefined {
  const files = listCodexFiles({ claudeProjects: '', codexSessions }, 40);
  const key = files.map((f) => `${f.file}:${f.size}`).join('|');
  if (codexCache?.key === key) return codexCache.value;
  let best: { at: string; rl: any; file: string } | undefined;
  for (const f of files) {
    let lines: Array<{ text: string }> = [];
    try {
      lines = readWindowBefore(f.file, f.size, TAIL).lines;
    } catch {
      continue;
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i]!.text;
      if (!t.includes('"rate_limits"')) continue;
      try {
        const rec = JSON.parse(t);
        if (rec?.type === 'event_msg' && rec.payload?.type === 'token_count' && rec.payload.rate_limits && typeof rec.timestamp === 'string') {
          if (!best || rec.timestamp > best.at) best = { at: rec.timestamp, rl: rec.payload.rate_limits, file: f.file };
          break;
        }
      } catch {
        // a torn line
      }
    }
  }
  codexCache = { key, value: best };
  return best;
}

export const CODEX_DAEMON_SOURCE = "Codex's daemon (account/rateLimits/updated, on Lattice Aspect's own connection)";
export const CODEX_ROLLOUT_SOURCE = 'Codex rollout telemetry (token_count → rate_limits), read-only';
export const CODEX_ACCOUNT_SOURCE = "Codex's app-server (account/rateLimits/read, an account read with no turn)";

/**
 * Codex's newest reading of three: its rollouts, the daemon's notification and, once the owner has turned it on, the
 * app-server's account/rateLimits/read (server/platform/codex-account-usage.ts). Each carries Codex's own figures.
 */
export function codexUsage(codexSessions: string, daemonReport: { observedAt: string; info: Record<string, unknown> } | undefined, now: number, accountRead?: { observedAt: string; info: Record<string, unknown> }): ProviderUsage {
  const fromRollout = (() => {
    try {
      return fs.existsSync(codexSessions) ? newestCodexRateLimits(codexSessions) : undefined;
    } catch {
      return undefined;
    }
  })();
  // the daemon's notification and the account read both carry { rateLimits } (Codex's app-server protocol)
  const candidates = [
    fromRollout ? { at: fromRollout.at, rl: fromRollout.rl, source: CODEX_ROLLOUT_SOURCE } : undefined,
    daemonReport && typeof daemonReport.info === 'object' ? { at: daemonReport.observedAt, rl: (daemonReport.info as any).rateLimits ?? daemonReport.info, source: CODEX_DAEMON_SOURCE } : undefined,
    accountRead && typeof accountRead.info === 'object' && (accountRead.info as any).rateLimits ? { at: accountRead.observedAt, rl: (accountRead.info as any).rateLimits, source: CODEX_ACCOUNT_SOURCE } : undefined,
  ].filter((c): c is { at: string; rl: any; source: string } => !!c);
  const pick = candidates.reduce<(typeof candidates)[number] | undefined>((m, c) => (!m || c.at > m.at ? c : m), undefined);
  if (!pick) return { provider: 'codex', state: 'unavailable', source: 'Codex rollouts and daemon notifications', scope: 'the Codex account signed in on this machine', windows: [], notes: ['No Codex rate-limit report has been recorded in recent rollouts.'] };
  const { windows, credits, notes } = codexWindows(pick.rl);
  return { provider: 'codex', state: now - Date.parse(pick.at) > STALE_MS ? 'stale' : 'observed', source: pick.source, observedAt: pick.at, scope: pick.source === CODEX_ACCOUNT_SOURCE ? 'the Codex account on the route you approved for managed Codex (Codex says which windows apply)' : 'the Codex account that ran the newest recorded turn (Codex says which windows apply)', windows, ...(credits ? { credits } : {}), notes };
}

/** Claude's limit types as its SDK names them (five_hour, seven_day, seven_day_opus...); anything else is not kept apart. */
export function claudeLimitType(info: unknown): string | undefined {
  const type = (info as { rateLimitType?: unknown } | null)?.rateLimitType;
  return typeof type === 'string' && /^[a-z0-9_]{1,40}$/.test(type) ? type : undefined;
}

/** The order windows are listed in: the 5-hour window, the weekly one, the per-model weekly ones (Fable's first, as
 * Claude's own usage card lists it), then the rest. */
const CLAUDE_ORDER = ['five_hour', 'seven_day', 'seven_day_overage_included', 'seven_day_opus', 'seven_day_sonnet'];

/**
 * rate_limit_event's per-window figures, from the anthropic-ratelimit-unified-* response headers. The CLI's schema marks
 * unifiedWindows internal and the SDK's types leave it out, but all 73 real reports on the owner’s install (2026-10-31) carry
 * it and none has a top-level utilization, so a figure read only from the top level never arrives. Unusable entries are
 * no reading.
 */
function unifiedWindow(info: any, type: string): { utilization: number; resetsAt?: unknown } | undefined {
  const w = info?.unifiedWindows?.[type];
  return typeof w?.utilization === 'number' && Number.isFinite(w.utilization) && w.utilization >= 0 ? w : undefined;
}

/** One Claude rate_limit_info object (stream-json) or quotaLimits record (transcript) → a window, as reported. */
export function claudeWindow(info: any): UsageWindow {
  const type = claudeLimitType(info);
  // the names every reader of Claude's limits shares (shared/limits.ts); a type it does not know keeps its own words
  const name = type ? CLAUDE_WINDOW[type] ?? type.replace(/_/g, ' ') : 'current window';
  const kind: UsageWindow['kind'] | undefined = type === 'five_hour' ? 'five-hour' : type?.startsWith('seven_day') ? 'weekly' : type ? 'other' : undefined;
  const own = type ? unifiedWindow(info, type) : undefined;
  const util = typeof info?.utilization === 'number' ? info.utilization : own?.utilization;
  // rate_limit_event reports a fraction, above 1 past a window's cap
  const used = util !== undefined ? Math.round(util * 1000) / 10 : undefined;
  const reset = epochIso(info?.resetsAt) ?? epochIso(own?.resetsAt);
  // extra usage serves the requests past it (Claude Code: isUsingOverage, status rejected with overage allowed or
  // allowed_warning): the carry-on never reads such a window as a block (shared/limits.ts exhaustedReading)
  const overage = info?.isUsingOverage === true || (info?.status === 'rejected' && (info?.overageStatus === 'allowed' || info?.overageStatus === 'allowed_warning'));
  return { name, ...(kind ? { kind } : {}), ...(typeof info?.status === 'string' ? { status: info.status } : {}), ...(used !== undefined ? { usedPercent: used } : {}), ...(reset ? { resetsAt: reset } : {}), ...(overage ? { overage: true } : {}) };
}

/** The windows a rate_limit_event carries besides the one it names, as readings of their own. Its status is the named window's, so they have none. */
function otherClaudeWindows(info: any): Array<Record<string, unknown>> {
  const named = claudeLimitType(info);
  return Object.keys(info?.unifiedWindows ?? {}).flatMap((type) => {
    const w = type !== named && claudeLimitType({ rateLimitType: type }) ? unifiedWindow(info, type) : undefined;
    return w ? [{ rateLimitType: type, utilization: w.utilization, resetsAt: w.resetsAt, ...(typeof info.isUsingOverage === 'boolean' ? { isUsingOverage: info.isUsingOverage } : {}) }] : [];
  });
}

export const STATUS_LINE_SOURCE = 'Claude Code status line';
/** The file scripts/claude-statusline.mjs writes, in the app's data folder. */
export const claudeStatusLineFile = (dataDir: string) => path.join(dataDir, 'usage', 'claude-statusline.json');

/** The status line's windows, each as a rate_limit_info-shaped reading (utilization a fraction, resetsAt in seconds). */
export interface ClaudeStatusLineReading {
  observedAt: string;
  windows: Array<{ rateLimitType: string; utilization: number; resetsAt?: number }>;
}

const STATUS_WINDOWS = ['five_hour', 'seven_day', 'spend_limit'];
let statusLineCache: { key: string; value?: ClaudeStatusLineReading } | undefined;

/**
 * The status-line file as one reading, or undefined when it is missing, too large, torn or not the script's. Its fields
 * are the documented ones (https://code.claude.com/docs/en/statusline): used_percentage 0 to 100, resets_at in Unix
 * seconds. A time ahead of this PC's clock is taken as now, so a skewed file never outranks a later reading for long.
 */
export function readClaudeStatusLine(file: string, now = Date.now()): ClaudeStatusLineReading | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size > 16 * 1024) return undefined;
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (statusLineCache?.key === key) return statusLineCache.value;
  let value: ClaudeStatusLineReading | undefined;
  try {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    const at = typeof rec?.writtenAt === 'string' ? Date.parse(rec.writtenAt) : NaN;
    const rl = rec?.version === 1 && rec.rate_limits && typeof rec.rate_limits === 'object' ? rec.rate_limits : undefined;
    const windows = rl && Number.isFinite(at) ? STATUS_WINDOWS.flatMap((type) => {
      const w = rl[type];
      const pct = w?.used_percentage;
      if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0) return [];
      return [{ rateLimitType: type, utilization: pct / 100, ...(typeof w.resets_at === 'number' && Number.isFinite(w.resets_at) && w.resets_at > 0 ? { resetsAt: w.resets_at } : {}) }];
    }) : [];
    if (windows.length) value = { observedAt: new Date(Math.min(at, now)).toISOString(), windows };
  } catch {
    // a torn or foreign file is no reading
  }
  statusLineCache = { key, value };
  return value;
}

const STREAM_SOURCE = "Claude Code's rate_limit_event, in a turn Lattice Aspect ran";
const QUOTA_SOURCE = 'quotaLimits Claude Code recorded on a rate-limit error in a transcript';

/**
 * Claude reports one limit per event, so each limit type keeps its own newest reading (byWindow, kept by the outbox): a
 * weekly report is not lost when a 5-hour one follows it. Each window carries the time it was reported.
 */
export function claudeUsage(stream: { observedAt: string; info: Record<string, unknown> } | undefined, facts: Map<string, FileFacts>, now: number, byWindow?: Record<string, { observedAt: string; info: Record<string, unknown> }>, statusLine?: ClaudeStatusLineReading): ProviderUsage {
  const readings = new Map<string, { at: string; info: any; source: string }>();
  const offer = (at: string, info: any, source: string) => {
    const key = claudeLimitType(info) ?? 'current';
    const had = readings.get(key);
    if (!had || at > had.at) readings.set(key, { at, info, source });
    for (const other of otherClaudeWindows(info)) offer(at, other, source);
  };
  for (const r of Object.values(byWindow ?? {})) if (r?.observedAt && r.info) offer(r.observedAt, r.info, STREAM_SOURCE);
  if (stream) offer(stream.observedAt, stream.info, STREAM_SOURCE);
  for (const f of facts.values()) {
    const q = f.meta.quota;
    if (q?.at) offer(q.at, q, QUOTA_SOURCE);
  }
  // the status line's reading wins a window only when it is newer than every other report of that window
  for (const w of statusLine?.windows ?? []) offer(statusLine!.observedAt, w, STATUS_LINE_SOURCE);
  // a reading without a limit type is shown only when nothing typed is newer
  const typed = [...readings.entries()].filter(([k]) => k !== 'current');
  const current = readings.get('current');
  if (current && typed.some(([, r]) => r.at >= current.at)) readings.delete('current');
  if (!readings.size)
    return {
      provider: 'claude',
      state: 'unavailable',
      source: 'Claude Code turn output, transcripts and its status line',
      scope: 'the Claude account signed in on this machine',
      windows: [],
      notes: ["Claude Code shows usage only inside a running session (its status line). Lattice Aspect reads no credentials and calls no private endpoint, so it shows Claude's limits only when Claude reports them: in a turn Lattice Aspect runs, a limit recorded in a transcript, or Claude Code's status line once its statusLine entry (System › Usage and limits) is in your Claude settings."],
    };
  const ordered = [...readings.entries()].sort(([a], [b]) => (CLAUDE_ORDER.indexOf(a) + 1 || 99) - (CLAUDE_ORDER.indexOf(b) + 1 || 99));
  const newest = ordered.reduce((m, [, r]) => (r.at > m.at ? r : m), ordered[0]![1]);
  const windows = ordered.map(([, r]) => ({ ...claudeWindow(r.info), observedAt: r.at }));
  // the report says extra usage pays but not how much is spent: the live reading gives that (mergeStoredSignIn)
  const credits: UsageCredits | undefined = windows.some((w) => covered(w, now)) ? { name: 'extra usage' } : undefined;
  const notes = typeof newest.info?.isUsingOverage === 'boolean' && newest.info.isUsingOverage ? ['Claude reported using overage.'] : [];
  if (!readings.has('seven_day')) notes.push("Claude has not reported its weekly window in the turns Lattice Aspect saw. A turn's report carries the windows that apply to the account, once Claude's first response arrives.");
  const sources = [...new Set(ordered.map(([, r]) => r.source))];
  const scope = newest.source === STATUS_LINE_SOURCE ? 'the Claude account signed in to Claude Code on this PC' : 'the Claude account those turns ran on';
  return { provider: 'claude', state: now - Date.parse(newest.at) > STALE_MS ? 'stale' : 'observed', source: sources.join('; '), observedAt: newest.at, scope, windows: sources.length > 1 ? windows.map((w, i) => ({ ...w, source: ordered[i]![1].source })) : windows, ...(credits ? { credits } : {}), notes };
}

/** What the CLIs reported as cost for turns Agentic OS ran in the last week: an estimate per turn, not an allowance. */
export function turnCosts(turns: AgentTurn[], now: number): UsageReport['costs'] {
  const since = new Date(now - 7 * 24 * HOUR).toISOString();
  const out: UsageReport['costs'] = [];
  for (const provider of ['claude', 'codex'] as AgentProvider[]) {
    const mine = turns.filter((t) => t.provider === provider && t.startedAt >= since && typeof t.costUsd === 'number');
    out.push({ provider, turns: mine.length, costUsd: Math.round(mine.reduce((s, t) => s + (t.costUsd ?? 0), 0) * 10000) / 10000, since, source: 'the cost each CLI reported for turns Lattice Aspect ran (Codex reports none)' });
  }
  return out;
}

export function slotViews(...snaps: Array<{ name: string; limit: number; held: number; waiting: number }>): SlotView[] {
  return snaps.map((s) => ({ name: s.name, limit: s.limit, held: s.held, waiting: s.waiting }));
}
