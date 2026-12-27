import type { ProviderUsage, UsageWindow } from '../../../shared/orchestration.js';
import { CLAUDE_WINDOW } from '../../../shared/limits.js';
import { BILLING_PERIOD_WINDOW, WEEK_MINUTES } from '../../../shared/platform.js';
import { claudeCredits, creditsHaveRoom, type UsageCredits } from '../../../shared/usage-credits.js';
import { codexWindows } from '../../orchestration/usage.js';
import { USAGE_ANSWER_CAPS, type UsageAnswerBucket, type UsageAnswerGroup, type UsageAnswerShape } from '../../../shared/usage-signin.js';
import { openStoredSignIn, type SignInDeps, type SignInState } from './core.js';
import { usageSource, type UsageSourceSpec } from './specs.js';

/**
 * One reader per provider: open the tool's sign-in through the core, ask the usage address with the headers the source
 * names, and turn the answer into the app's usage reading (shared/orchestration.ts, ProviderUsage), marked as read with
 * the tool's own sign-in. The core holds the sign-in and owns the request's sign-in and User-Agent headers; nothing here
 * sees the token, reads a store or sets either header.
 *
 * The answers' shapes come from the research and OpenQuota's source (specs.ts), which nothing here probed live. So each
 * parser takes only fields it can name: anything missing, out of range or of the wrong kind is "no reading" with a plain
 * reason, never a figure made up to fill the row. An answer that says there is nothing to show and is no fault (Cursor's
 * account with no subscription) is said in a few words for the row (`brief`), not as a failure.
 */

export type ReadOutcome =
  | { ok: true; usage: ProviderUsage; /** What the answer held, as structure only, for a reading that keeps it (Antigravity). */ shape?: UsageAnswerShape }
  | {
    ok: false; reason: string;
    /** The core's state when the sign-in itself stopped it ('off', 'expired', ...); 'answer' when the provider's answer did;
     * 'unreported' when the provider answered that it has nothing to show and that is no fault (no subscription). */
    stage: SignInState | 'answer' | 'unreported';
    /** A few words for the usage row's own line, when it is no fault ("not signed in to Cursor"). */
    brief?: string;
    shape?: UsageAnswerShape;
  };

export type Parsed = { ok: true; windows: UsageWindow[]; credits?: UsageCredits; notes: string[]; plan?: string } | { ok: false; reason: string; brief?: string };

export const signInSource = (spec: UsageSourceSpec): string => `${spec.signIn.tool}'s own sign-in on this PC, asked live of ${spec.signIn.hosts[0]}`;

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const pct = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000 ? Math.round(v * 10) / 10 : undefined);
const plainWord = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z0-9 _.-]{1,40}$/.test(v.trim()) ? v.trim() : undefined);
/** A number, or a number written as text (as protobuf JSON writes a 64-bit one). */
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : undefined);

/** A reset time as epoch seconds, epoch milliseconds or an ISO time; anything else is none. */
function resetIso(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v < 1e11 ? v * 1000 : v).toISOString();
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return new Date(n < 1e11 ? n * 1000 : n).toISOString();
    const t = Date.parse(v);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return undefined;
}

// ------------------------------------------------------------------------------------------------------- Claude

/**
 * research: `five_hour`, `seven_day`, `seven_day_sonnet` (and TaskbarQuota's `seven_day_opus`), each `utilization` +
 * `resets_at`. seven_day_overage_included is in the list of limits Claude Code itself reads from this answer, under the
 * name "Fable limit" (the installed CLI, 2026-11-12): without it Claude's row showed the all-models figure alone, with
 * nothing to say which limit it was. The answer's other keys (seven_day_cowork, seven_day_omelette,
 * seven_day_oauth_apps) have no name in Claude Code either and are left out. The names are the ones every reader of
 * Claude's limits shares (shared/limits.ts).
 */
const CLAUDE_WINDOWS: Array<{ key: string; kind: UsageWindow['kind']; minutes: number }> = [
  { key: 'five_hour', kind: 'five-hour', minutes: 300 },
  { key: 'seven_day', kind: 'weekly', minutes: 10080 },
  { key: 'seven_day_overage_included', kind: 'weekly', minutes: 10080 },
  { key: 'seven_day_opus', kind: 'weekly', minutes: 10080 },
  { key: 'seven_day_sonnet', kind: 'weekly', minutes: 10080 },
];

/**
 * Claude's usage answer. `utilization` is taken as a percentage (0 to 100, above 100 past a cap): the research does not
 * say which, and this is how the endpoint is described by the tools that read it; the names match the windows the app
 * already shows for Claude (orchestration/usage.ts, claudeWindow), so the history keeps one line per window.
 */
export function parseClaudeUsage(json: unknown): Parsed {
  const doc = obj(json);
  if (!doc) return { ok: false, reason: 'Anthropic answered with something that is not a usage reading.' };
  const windows: UsageWindow[] = [];
  for (const w of CLAUDE_WINDOWS) {
    const raw = obj(doc[w.key]);
    if (!raw) continue;
    const used = pct(raw.utilization);
    if (used === undefined) continue;
    const reset = resetIso(raw.resets_at);
    windows.push({ name: CLAUDE_WINDOW[w.key]!, kind: w.kind, windowMinutes: w.minutes, usedPercent: used, ...(reset ? { resetsAt: reset } : {}) });
  }
  // The per-model weekly limits (Fable's): this answer carries them in `limits`, each `kind: "weekly_scoped"` with the
  // model's own name in `scope.model.display_name`, `percent` used and `resets_at`. That is where Claude Code's /usage
  // panel takes its "Current week (<model>)" rows from (read in the installed CLI, 2026-11-12) and OpenQuota its Fable row
  // (claude/mapper.rs and its fixture). The first fix read only `seven_day_overage_included`, which this answer did not
  // hold on the owner's account: his row still showed one meter. Any model named is kept, under the model's own name.
  for (const entry of Array.isArray(doc.limits) ? doc.limits : []) {
    const limit = obj(entry);
    const model = plainWord(obj(obj(limit?.scope)?.model)?.display_name);
    const used = pct(limit?.percent);
    if (!limit || limit.kind !== 'weekly_scoped' || !model || used === undefined) continue;
    const name = `weekly window (${model})`;
    if (windows.some((w) => w.name.toLowerCase() === name.toLowerCase())) continue;
    const reset = resetIso(limit.resets_at);
    windows.push({ name, kind: 'weekly', windowMinutes: 10080, usedPercent: used, ...(reset ? { resetsAt: reset } : {}) });
  }
  if (!windows.length) return { ok: false, reason: 'Anthropic’s answer held no usage window this app recognises.' };
  const notes: string[] = [];
  const extra = obj(doc.extra_usage);
  if (extra?.is_enabled === true) notes.push('Anthropic reports extra usage turned on for this account.');
  // extra usage serves the requests past a used-up window, until its own monthly limit
  const credits = claudeCredits(extra), pays = !!credits && creditsHaveRoom(credits);
  return { ok: true, windows: pays ? windows.map((w) => (w.usedPercent! >= 100 ? { ...w, overage: true } : w)) : windows, ...(credits ? { credits } : {}), notes };
}

// -------------------------------------------------------------------------------------------------------- Codex

/**
 * Codex's usage answer. research: `rate_limit.primary_window` and `secondary_window`, each `used_percent`,
 * `limit_window_seconds` (18000 the session window, 604800 the weekly one) and `reset_at` or `reset_after_seconds`;
 * `plan_type`. Beside them `credits` (has_credits, unlimited, balance), `rate_limit_reached_type` ({ type }) and
 * `spend_control` ({ reached }), as Codex's own reader of this answer names them (the installed CLI 0.169.0, 2026-12-23).
 * Turned into the rate_limits shape Codex itself reports, so the windows are named exactly as the app's other Codex
 * readings (codexWindows) and share their history.
 */
export function parseCodexUsage(json: unknown, now: number): Parsed {
  const doc = obj(json);
  const rl = obj(doc?.rate_limit);
  if (!doc || !rl) return { ok: false, reason: 'OpenAI’s answer held no rate_limit section.' };
  const one = (v: unknown) => {
    const w = obj(v);
    const used = pct(w?.used_percent);
    if (!w || used === undefined) return undefined;
    const secs = typeof w.limit_window_seconds === 'number' && Number.isFinite(w.limit_window_seconds) && w.limit_window_seconds > 0 ? w.limit_window_seconds : undefined;
    const after = typeof w.reset_after_seconds === 'number' && Number.isFinite(w.reset_after_seconds) && w.reset_after_seconds >= 0 ? w.reset_after_seconds : undefined;
    const at = resetIso(w.reset_at) ?? (after !== undefined ? new Date(now + after * 1000).toISOString() : undefined);
    return { used_percent: used, ...(secs ? { window_minutes: Math.round(secs / 60) } : {}), ...(at ? { resets_at: Math.floor(Date.parse(at) / 1000) } : {}) };
  };
  const primary = one(rl.primary_window), secondary = one(rl.secondary_window);
  if (!primary && !secondary) return { ok: false, reason: 'OpenAI’s answer held no usage window this app recognises.' };
  const plan = plainWord(doc.plan_type);
  const reached = plainWord(obj(doc.rate_limit_reached_type)?.type ?? doc.rate_limit_reached_type);
  const { windows, credits, notes } = codexWindows({ ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}), ...(plan ? { plan_type: plan } : {}), ...(obj(doc.credits) ? { credits: doc.credits } : {}), ...(reached ? { rate_limit_reached_type: reached } : {}), ...(obj(doc.spend_control)?.reached === true ? { spend_control_reached: true } : {}) });
  return { ok: true, windows, ...(credits ? { credits } : {}), notes, ...(plan ? { plan } : {}) };
}

// --------------------------------------------------------------------------------------------------------- Grok

/**
 * xAI's billing answer for the Grok CLI's sign-in. OpenQuota (grok/mapper.rs, with a captured answer as its fixture):
 * `config.creditUsagePercent`, the percentage used, left out when it is 0 (a protobuf default); `config.currentPeriod`
 * with `type`, `start` and `end` (RFC 3339). A period of type USAGE_PERIOD_TYPE_WEEKLY, or one seven days long, is the
 * weekly window; any other is the billing period, by that name (shared/platform.ts), with its length when both ends are
 * given. A percentage missing is read as 0 only when the answer names its period; with neither there is no reading.
 */
export function parseGrokUsage(json: unknown): Parsed {
  const config = obj(obj(json)?.config);
  if (!config) return { ok: false, reason: 'xAI’s billing answer held no config section.' };
  const period = obj(config.currentPeriod);
  const raw = config.creditUsagePercent;
  const used = raw === undefined ? (period ? 0 : undefined) : pct(num(raw));
  if (used === undefined) return { ok: false, reason: raw === undefined ? 'xAI’s billing answer named neither a usage period nor a usage percentage.' : 'xAI’s billing answer held a usage percentage this app cannot read.' };
  const start = resetIso(period?.start), end = resetIso(period?.end);
  if (start && end && Date.parse(end) <= Date.parse(start)) return { ok: false, reason: 'xAI’s billing answer named a usage period that ends before it starts.' };
  const days = start && end ? (Date.parse(end) - Date.parse(start)) / 86_400_000 : undefined;
  const weekly = period?.type === 'USAGE_PERIOD_TYPE_WEEKLY' || (days !== undefined && Math.abs(days - 7) < 0.05);
  const minutes = weekly ? WEEK_MINUTES : days !== undefined ? Math.round(days * 1440) : undefined;
  return { ok: true, notes: [], windows: [{ name: weekly ? 'weekly window' : BILLING_PERIOD_WINDOW, kind: weekly ? 'weekly' : 'other', usedPercent: used, ...(minutes ? { windowMinutes: minutes } : {}), ...(end ? { resetsAt: end } : {}) }] };
}

// -------------------------------------------------------------------------------------------------- Antigravity

/** The two lengths a pool of Antigravity's has, as its bucket's `window` (or the end of its id) says them. */
const ANTIGRAVITY_SPANS = {
  '5h': { kind: 'five-hour', minutes: 300, name: (model: string) => `5-hour window (${model})` },
  weekly: { kind: 'weekly', minutes: WEEK_MINUTES, name: (model: string) => `weekly window (${model})` },
} as const satisfies Record<string, { kind: UsageWindow['kind']; minutes: number; name: (model: string) => string }>;
type AntigravitySpan = keyof typeof ANTIGRAVITY_SPANS;

/**
 * Antigravity's pools whose bucket ids are known, in the order the row shows them, each under a name that stays the same
 * (the usage history keeps one line per name). OpenQuota (antigravity/mapper.rs) names four: Gemini's, and the one for
 * Claude and the other models that are not Gemini ("3p"), each a 5-hour and a weekly window. Gemini 4 Argon and Gemini 4
 * Carbon have a weekly pool of their own and no 5-hour one (`gemini-argon-wtu-weekly`, `gemini-carbon-wtu-weekly`), as
 * two other open tools that read this answer describe it (antigravity-panel's docs/QUOTA_DATA_MODEL.md, cockpit-tools'
 * antigravityQuotaWindows.json; read 2026-11-24 for these facts alone, no code taken). Reading only OpenQuota's four
 * left an account that works on Argon with a row of pools it never uses (2026-11-24).
 */
const ANTIGRAVITY_POOLS: Array<{ id: string; model: string; span: AntigravitySpan }> = [
  { id: 'gemini-5h', model: 'Gemini', span: '5h' },
  { id: 'gemini-weekly', model: 'Gemini', span: 'weekly' },
  { id: 'gemini-argon-wtu-weekly', model: 'Gemini 4 Argon', span: 'weekly' },
  { id: 'gemini-carbon-wtu-weekly', model: 'Gemini 4 Carbon', span: 'weekly' },
  { id: '3p-5h', model: 'Claude', span: '5h' },
  { id: '3p-weekly', model: 'Claude', span: 'weekly' },
];

/** A bucket id as it can be printed in a note: a short plain word. */
const plainId = (v: string): string | undefined => (/^[A-Za-z0-9._:-]{1,60}$/.test(v) ? v : undefined);

/** Which length a bucket is for: its `window` ("5h", "weekly"), else the end of its id ("…-5h", "…-weekly"). */
function antigravitySpan(id: string, window: unknown): AntigravitySpan | undefined {
  const said = typeof window === 'string' ? window.trim().toLowerCase() : '';
  if (said === '5h' || said === 'weekly') return said;
  const end = /(?:^|[-_:])(5h|weekly)$/i.exec(id)?.[1]?.toLowerCase();
  return end === '5h' || end === 'weekly' ? end : undefined;
}

/** A model's name from a bucket id nobody has named yet: "gemini-xenon-wtu-weekly" is "Gemini Xenon". */
function modelFromId(id: string): string | undefined {
  const stem = id.replace(/(?:^|[-_:])(5h|weekly)$/i, '').replace(/[-_:]wtu$/i, '');
  return plainWord(stem.split(/[-_:.]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '));
}

/**
 * Google's retrieveUserQuotaSummary answer for Antigravity's sign-in. OpenQuota (antigravity/mapper.rs, with its fixture
 * quota_summary.json): `response.groups[].buckets[]` (or `groups[]` at the top), each with `bucketId`,
 * `remainingFraction` (0 to 1) and `resetTime` (RFC 3339). Used is round((1 - remainingFraction) × 100).
 *
 * Every pool the answer names is read, not a fixed list (2026-11-24: the list held four ids, Google had added a pool per
 * newer model, and a pool that was not on it was dropped without a word, so the owner's row stood at two unused Claude
 * pools for eleven days while his agent worked on Gemini). A bucket whose id is known keeps its name. Any other is named
 * from its group's own `displayName` (Google's name for the model family), else from its id, with its length from its
 * `window` or the end of its id; so a pool Google adds shows by itself, with no change here. The other fields are as the
 * open tools above describe them: `window`, `displayName` on the group, `disabled` (a pool the plan cannot use: left
 * out), and `remainingAmount` in place of the fraction (an amount with no limit beside it: no percentage).
 *
 * Never a figure made up: a pool with no fraction, or one out of range, is not a window. It is named in a note instead,
 * as is a pool whose length is not said, so the row's own words say what the answer held that could not be shown. The
 * first bucket of an id is the one read, and a name is used once.
 */
export function parseAntigravityUsage(json: unknown): Parsed {
  const doc = obj(json);
  const inner = obj(doc?.response);
  const groups = inner?.groups ?? doc?.groups;
  // buckets beside the groups: the answer's older shape, still read
  const loose = inner?.buckets ?? doc?.buckets;
  if (!Array.isArray(groups) && !Array.isArray(loose)) return { ok: false, reason: 'Google’s answer held no quota groups.' };
  // every bucket once, by its id, with its group's name; a pool the plan cannot use (`disabled`) is no pool of this account's
  const named: Array<{ id: string; known: number; family?: string; bucket: Record<string, unknown> }> = [];
  const seen = new Set<string>();
  let unprintable = 0;
  for (const g of [...(Array.isArray(groups) ? groups : []), ...(Array.isArray(loose) ? [{ buckets: loose }] : [])]) {
    const group = obj(g);
    const family = plainWord(group?.displayName);
    for (const b of Array.isArray(group?.buckets) ? group.buckets : []) {
      const bucket = obj(b);
      if (!bucket || typeof bucket.bucketId !== 'string' || !bucket.bucketId.trim()) continue;
      const id = plainId(bucket.bucketId.trim());
      if (!id) { unprintable++; continue; }
      if (seen.has(id)) continue;
      seen.add(id);
      if (bucket.disabled !== true) named.push({ id, known: ANTIGRAVITY_POOLS.findIndex((p) => p.id === id), ...(family ? { family } : {}), bucket });
    }
  }
  const windows: UsageWindow[] = [], names = new Set<string>();
  const noShare: string[] = [], noPlace: string[] = [];
  // the known pools first, in the row's order, so each keeps its name; then the others, in the answer's order
  const inOrder = [...named.filter((n) => n.known >= 0).sort((a, b) => a.known - b.known), ...named.filter((n) => n.known < 0)];
  for (const { id, known, family, bucket } of inOrder) {
    const pool = known >= 0 ? ANTIGRAVITY_POOLS[known]! : undefined;
    const span = pool?.span ?? antigravitySpan(id, bucket.window);
    const how = span ? ANTIGRAVITY_SPANS[span] : undefined;
    // an id nobody has named: its group's name, or the id's own when a pool of that length already has the group's
    const name = how ? [pool?.model, family, modelFromId(id)].filter((m): m is string => !!m).map((m) => how.name(m)).find((n) => !names.has(n.toLowerCase())) : undefined;
    if (!how || !name) { noPlace.push(id); continue; }
    names.add(name.toLowerCase());
    const left = num(bucket.remainingFraction);
    if (left === undefined || left < 0 || left > 1) { noShare.push(`${name}${bucket.remainingAmount !== undefined ? ' (counted as an amount)' : ''}`); continue; }
    const reset = typeof bucket.resetTime === 'string' ? resetIso(bucket.resetTime) : undefined;
    windows.push({ name, kind: how.kind, windowMinutes: how.minutes, usedPercent: Math.round((1 - left) * 100), ...(reset ? { resetsAt: reset } : {}) });
  }
  const notes: string[] = [];
  if (noShare.length) notes.push(`Google’s answer named ${noShare.length === 1 ? 'a pool' : 'pools'} without a remaining share this app can read, so ${noShare.length === 1 ? 'it has' : 'they have'} no figure here: ${noShare.join(', ')}.`);
  if (noPlace.length) notes.push(`Google’s answer named ${noPlace.length === 1 ? 'a pool' : 'pools'} this app cannot place as a 5-hour or a weekly window: ${noPlace.join(', ')}.`);
  if (unprintable) notes.push(`Google’s answer named ${unprintable === 1 ? 'a pool under an id' : `${unprintable} pools under ids`} this app does not print.`);
  if (!windows.length) return { ok: false, reason: ['Google’s answer held no quota pool with a figure this app can show.', ...notes].join(' ') };
  return { ok: true, windows, notes };
}

/// ------------------------------------------------------------------------------------------- what the answer held

/** A field's name as it can be kept: a short identifier. Anything else is counted, not kept. */
const fieldName = (v: string): string | undefined => (/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(v) ? v : undefined);
/** A provider's own label as it can be kept: a short plain word with no long run of digits (an id or a number would be one). */
const labelOf = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t && t.length <= max && /^[A-Za-z0-9 ._:-]+$/.test(t) && !/\d{6,}/.test(t) ? t : undefined;
};

/** The fields of a bucket and of a group that the reader uses; any other name is listed as not used. */
const BUCKET_FIELDS = new Set(['bucketId', 'window', 'disabled', 'remainingFraction', 'remainingAmount', 'resetTime']);
const GROUP_FIELDS = new Set(['displayName', 'buckets']);

/**
 * What Google's quota answer held, as structure only (shared/usage-signin.ts, UsageAnswerShape, says what is kept and
 * why none of it is the account's). Made from the parsed answer alone: nothing of the request, the sign-in or the
 * headers is in reach here. Names and yes-or-no only; no figure, no time, no value of a field the reader does not know.
 */
export function describeAntigravityAnswer(json: unknown): Pick<UsageAnswerShape, 'fields' | 'groups' | 'unread' | 'more'> {
  const caps = USAGE_ANSWER_CAPS;
  let more = false;
  const fields: string[] = [], unread: string[] = [];
  const keep = (list: string[], name: string | undefined, cap: number) => {
    if (!name || list.includes(name)) { if (!name) more = true; return; }
    if (list.length >= cap) { more = true; return; }
    list.push(name);
  };
  const doc = obj(json);
  for (const k of Object.keys(doc ?? {})) keep(fields, fieldName(k), caps.fields);
  const inner = obj(doc?.response);
  for (const k of Object.keys(inner ?? {})) { const n = fieldName(k); keep(fields, n ? `response.${n}` : undefined, caps.fields); }
  const bucketsOf = (list: unknown): UsageAnswerBucket[] => {
    const out: UsageAnswerBucket[] = [];
    for (const b of Array.isArray(list) ? list : []) {
      const bucket = obj(b);
      if (!bucket) continue;
      if (out.length >= caps.buckets) { more = true; break; }
      for (const k of Object.keys(bucket)) if (!BUCKET_FIELDS.has(k)) { const n = fieldName(k); keep(unread, n ? `bucket.${n}` : undefined, caps.unread); }
      const id = labelOf(bucket.bucketId, 60), window = labelOf(bucket.window, 20);
      out.push({
        ...(id ? { id } : {}), ...(window ? { window } : {}), ...(bucket.disabled === true ? { disabled: true as const } : {}),
        share: num(bucket.remainingFraction) !== undefined ? 'fraction' : bucket.remainingAmount !== undefined ? 'amount' : 'none',
        reset: typeof bucket.resetTime === 'string' && !!bucket.resetTime.trim(),
      });
    }
    return out;
  };
  const groups: UsageAnswerGroup[] = [];
  const listed = inner?.groups ?? doc?.groups;
  for (const g of Array.isArray(listed) ? listed : []) {
    const group = obj(g);
    if (!group) continue;
    if (groups.length >= caps.groups) { more = true; break; }
    for (const k of Object.keys(group)) if (!GROUP_FIELDS.has(k)) { const n = fieldName(k); keep(unread, n ? `group.${n}` : undefined, caps.unread); }
    const name = labelOf(group.displayName, 40);
    groups.push({ ...(name ? { name } : {}), buckets: bucketsOf(group.buckets) });
  }
  const loose = inner?.buckets ?? doc?.buckets;
  if (Array.isArray(loose) && groups.length < caps.groups) groups.push({ loose: true, buckets: bucketsOf(loose) });
  return { fields, groups, unread, ...(more ? { more: true as const } : {}) };
}

// ------------------------------------------------------------------------------------------------------ the read

function parse(spec: UsageSourceSpec, json: unknown, now: number): Parsed {
  if (spec.provider === 'claude') return parseClaudeUsage(json);
  if (spec.provider === 'codex') return parseCodexUsage(json, now);
  if (spec.provider === 'grok') return parseGrokUsage(json);
  if (spec.provider === 'antigravity') return parseAntigravityUsage(json);
  return { ok: false, reason: `No parser is set up for ${spec.signIn.tool}'s usage answer.` };
}

const SCOPE: Record<string, string> = {
  claude: 'the Claude account signed in to Claude Code on this PC',
  codex: 'the ChatGPT account signed in to Codex on this PC (OpenAI says which windows apply)',
  grok: 'the xAI account signed in to the Grok CLI on this PC',
  antigravity: 'the Google account signed in to Antigravity on this PC',
};

/**
 * One ask of one provider. Off opens nothing; a lapsed sign-in asks nothing and gives the core's own sentence; any answer
 * that is not a recognisable reading is no reading, with why. A provider with a second host is asked there when the
 * first fails for any reason but a refused sign-in.
 *
 * A provider whose route answers in full only to a client it knows (Antigravity; specs.ts, `clientMark`) is asked first
 * with the tool's client mark beside this app's name, when the tool's version is known here. When that ask gives nothing
 * (anything but a refused sign-in), it is asked as before, without the mark, and its second host only ever that way: the
 * second host's Gemini pools are not the ones agy draws on (CC Switch's notes, as measured by its authors), while the
 * Claude and GPT pools are the same on both. For Antigravity, what each ask answered and what the answer held is kept
 * as structure (`shape`), whether or not it gave a reading.
 */
export async function readStoredSignInUsage(spec: UsageSourceSpec, deps: SignInDeps): Promise<ReadOutcome> {
  const now = (deps.now ?? Date.now)();
  if (spec.provider === 'cursor') return { ok: false, stage: 'off', reason: 'Cursor (removed)' };
  const handle = await openStoredSignIn(spec.signIn, deps, spec.company);
  if (handle.state !== 'ready') return { ok: false, stage: handle.state, reason: handle.reason ?? `${spec.signIn.tool}'s sign-in cannot be used.`, ...(handle.brief ? { brief: handle.brief } : {}) };
  const headers = { ...spec.headers };
  if (spec.provider === 'codex') {
    // research: the account id goes with the request as ChatGPT-Account-Id; without one the request is still made
    const account = handle.facts.account;
    if (account && /^[A-Za-z0-9_-]{1,100}$/.test(account)) headers['ChatGPT-Account-Id'] = account;
  }
  const asks: UsageAnswerShape['asks'] = [];
  const ask = async (url: string, identified = false) => {
    const got = await handle.request(url, { method: spec.method ?? 'GET', headers, ...(spec.method === 'POST' ? { body: spec.body ?? {} } : {}), ...(identified ? { identified: true } : {}) });
    // the host is one of the spec's own (the core refuses any other), so it is a name this app wrote, not the account's
    if (asks.length < USAGE_ANSWER_CAPS.asks) asks.push({ host: new URL(url).hostname, as: identified ? 'identified' : 'plain', status: got.status, ok: got.ok });
    return got;
  };
  const named = handle.identifies ? await ask(spec.url, true) : undefined;
  let answer = named && (named.ok || named.status === 401) ? named : await ask(spec.url);
  for (const next of spec.fallbackUrls ?? []) {
    if (answer.ok || answer.status === 401 || answer.status === 403) break;
    answer = await ask(next);
  }
  const observedAt = new Date(now).toISOString();
  const shape: { shape?: UsageAnswerShape } = spec.provider === 'antigravity' ? { shape: { at: observedAt, asks, ...describeAntigravityAnswer(answer.ok ? answer.json : undefined) } } : {};
  if (!answer.ok) return { ok: false, stage: 'answer', reason: answer.error ?? `${spec.signIn.tool}'s provider gave no usage reading.`, ...shape };
  const parsed = parse(spec, answer.json, now);
  if (!parsed.ok) return parsed.brief ? { ok: false, stage: 'unreported', reason: parsed.reason, brief: parsed.brief, ...shape } : { ok: false, stage: 'answer', reason: parsed.reason, ...shape };
  // the plan: from the answer, else from the provider's own plan address (its failure is no fault), else the sign-in's
  let plan = parsed.plan, fromProvider = !!parsed.plan;
  if (!plan && spec.plan) {
    const told = await handle.get(spec.plan.url, headers);
    plan = told.ok ? plainWord(obj(told.json)?.[spec.plan.field]) : undefined;
    fromProvider = !!plan;
  }
  for (const fact of plan ? [] : spec.planFacts ?? []) {
    plan = plainWord(handle.facts[fact]);
    if (plan) break;
  }
  const notes = [...parsed.notes];
  const WITHOUT_VERSION = 'Asked that way, Google has sent only the Claude and GPT limits, so others may be missing here.';
  // the reading came from an ask without the tool's client mark: say so, since such an answer is not the whole of it
  if (spec.signIn.clientMark && answer !== named) {
    notes.push(named
      ? `${spec.company} gave no reading when the app named ${spec.signIn.tool}'s version (${named.status ? `it answered ${named.status}` : 'no answer'}), so the app asked again without it. ${WITHOUT_VERSION}`
      : `The app couldn't find out which version of ${spec.signIn.tool}'s command-line program (agy) is on this PC, so it asked ${spec.company} without it. ${WITHOUT_VERSION}`);
  }
  if (plan && !notes.some((n) => n.startsWith('Plan reported'))) notes.push(fromProvider ? `Plan reported by ${spec.company}: ${plan}.` : `Plan named in ${spec.signIn.tool}'s sign-in: ${plan}.`);
  return { ok: true, usage: { provider: spec.provider, state: 'observed', source: signInSource(spec), observedAt, scope: SCOPE[spec.provider] ?? `the account signed in to ${spec.signIn.tool} on this PC`, windows: parsed.windows.map((w) => ({ ...w, observedAt, source: signInSource(spec) })), ...(parsed.credits ? { credits: parsed.credits } : {}), notes }, ...shape };
}

/** For a provider id: its reader, or a refusal when no spec names it. */
export async function readUsageFor(provider: string, deps: SignInDeps): Promise<ReadOutcome> {
  const spec = usageSource(provider);
  return spec ? readStoredSignInUsage(spec, deps) : { ok: false, stage: 'unreadable', reason: 'No usage source is set up for this provider.' };
}
