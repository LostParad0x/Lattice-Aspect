import type { Backend, ManagedConfig } from './unified.js';
import type { ProviderUsage } from './orchestration.js';
import type { LocalRuntime } from './local-runtimes.js';
import type { RuntimeKey } from './runtimes.js';
import { RUNTIME_NAME } from './identity.js';

/**
 * Carry on when a limit is hit (upgrade plan addition A, 2026-11-11): recognising that a turn ended at a limit, from what
 * the runtime itself reported, and saying so in plain words. Pure: nothing here reads a file, starts or sends anything.
 *
 * The rules, in the order they are applied:
 *  - Only a turn that failed, or whose outcome is unknown, is looked at. A turn that finished, or that the owner stopped,
 *    never carries a finding.
 *  - The runtime's own typed report decides first (Claude's assistant `error` and `terminal_reason`, its rate_limit_event,
 *    Codex's codexErrorInfo, an HTTP status a runtime reports, a server's error type). A code that is not a limit (a
 *    sign-in failure, an overloaded server) is no finding, whatever the words say.
 *  - The provider's own words come next, matched against fixed phrases, and are quoted so the owner reads them himself.
 *  - The app's own usage reading comes last: a failed turn while that account's reading shows a window used up says both,
 *    as two facts, never that one caused the other.
 *  - Anything else is no finding: the failure stays the failure it is.
 * A context-length limit is a different thing from a usage limit and is kept apart: waiting does not end it.
 */

export type LimitKind = 'usage' | 'rate' | 'billing' | 'context';

/**
 * What an adapter saw of its turn's end, exactly as the runtime reported it (never interpreted there), attached to the
 * turn's result (contract.ts RuntimeHandle['done']). Every field is optional and bounded by the adapter.
 */
export interface TurnSignal {
  /** The runtime's own error code: Claude's assistant `error` (rate_limit, billing_error...), Codex's codexErrorInfo, a
   * JSON-RPC error code, a model server's error type or code. */
  code?: string;
  /** An HTTP status the runtime reported (Claude's api_error_status, Codex's httpStatusCode, a model server's answer). */
  httpStatus?: number;
  /** Claude's terminal_reason. */
  terminalReason?: string;
  /** The provider's own words for the failure (at most 600 characters). */
  words?: string;
  /** Claude's newest rate_limit_info in this turn (status, limit type, resetsAt in seconds, overage). */
  rateLimit?: { status?: string; type?: string; resetsAt?: number; overageStatus?: string; overageDisabledReason?: string };
  /** Codex: rateLimitReachedType from this turn's account/rateLimits/updated. */
  reachedType?: string;
}

/** A usage reading that shows a window used up, as the app holds it (orchestration usage rows). */
export interface ExhaustedReading { provider: string; window: string; usedPercent?: number; resetsAt?: string; source: string; observedAt: string }

/** Where a task went from a conversation that stopped at a limit (the carry-on's own record). */
export interface CarryOnRecord { key: string; provider: Backend; runtime: RuntimeKey; title: string; dispatchId: string; at: string }

/**
 * A recognised limit, kept on the turn's action (ManagedAction.limit). basis: 'code', the runtime's typed report; 'words',
 * the provider's own words; 'reading', the app's usage reading. evidence: what was matched, in plain words.
 */
export interface LimitFinding {
  version: 1;
  kind: LimitKind;
  runtime: RuntimeKey;
  basis: 'code' | 'words' | 'reading';
  evidence: string;
  /** The provider's words, quoted as they came (at most 400 characters). */
  words?: string;
  /** Which window, when known ("weekly window", "5-hour window"). */
  window?: string;
  resetsAt?: string;
  /** Where the reset time came from, when it did not come with the failure itself. */
  resetSource?: string;
  /** The turn's own outcome: 'unknown' when the runtime may have done work before it stopped. */
  outcome: 'failed' | 'unknown';
  observedAt: string;
  handedTo?: CarryOnRecord[];
}

export const LIMIT_WORDS_MAX = 400;
const STALE_MS = 6 * 60 * 60 * 1000;

const CONTEXT_CODES = new Set(['contextwindowexceeded', 'context_length_exceeded', 'exceed_context_size_error', 'context_window_exceeded']);
const USAGE_CODES = new Set(['usagelimitexceeded', 'usage_limit_reached', 'usage_limit_exceeded']);
const BILLING_CODES = new Set(['billing_error', 'insufficient_quota', 'payment_required', 'credits_required', 'out_of_credits']);
const RATE_CODES = new Set(['rate_limit', 'rate_limit_exceeded', 'ratelimitexceeded', 'rate_limit_error', 'too_many_requests']);
/** Codes that say the stop was something else (a sign-in, an overloaded server, a bad request): never read as a limit,
 * whatever the words or the reading say. Not a complete list: any other code that is not a limit code above still keeps
 * an account's limit report from deciding (see GENERIC_CODES). */
const OTHER_CODES = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'unauthorized', 'overloaded', 'serveroverloaded', 'server_error', 'internalservererror', 'model_not_found', 'cloud_credential_error', 'sandboxerror', 'badrequest', 'threadrollbackfailed']);
/** Codes that name no failure of their own (Codex's codexErrorInfo `other`, Claude's assistant error `unknown`). Only with
 * one of these, or no code at all, may an account's limit report (Claude's rejected window, Codex's reached type) decide
 * that the turn stopped at a limit: a failure named as anything else stays that failure (review of addition A). */
const GENERIC_CODES = new Set(['other', 'unknown']);
/** Claude's overage statuses that mean extra usage serves the request although the window is used up (Claude Code
 * computes isUsingOverage as status rejected with overage allowed or allowed_warning): not a block. */
const OVERAGE_SERVES = new Set(['allowed', 'allowed_warning']);
/** Claude's terminal reasons that say the conversation is too long for the model's window. */
const CONTEXT_TERMINAL = new Set(['prompt_too_long']);

/** Fixed phrases in a provider's own words, checked in this order (a context phrase wins over a limit phrase). */
const WORDS: ReadonlyArray<readonly [LimitKind, RegExp]> = [
  ['context', /\b(context (length|window|size)|maximum context|prompt is too long|input is too long|too many tokens in (the )?(prompt|request|input)|exceeds? (the )?(available |model'?s? )?context)/i],
  ['billing', /\b(insufficient (credits?|balance|funds|quota)|credit balance is too low|out of credits?|exceeded your current quota|payment required|billing (error|issue|hard limit)|no credits? (left|remaining))/i],
  // a quota is a provider's only when its words say whose: a request, model, token or API quota, or a quota metric
  // ("Quota exceeded for quota metric 'Generate requests'"). A bare "quota exceeded" is also a disk's (EDQUOT).
  ['usage', /\b(usage limit|hit your (session |usage |weekly |daily |monthly )?limit|(session|weekly|daily|monthly|plan) limit (reached|exceeded|hit)|quota (exceeded|exhausted|reached) for (the )?(quota metric|metric|requests?|model|tokens?)|(api|request|requests|usage|model|token|tokens|daily|monthly|plan) quota (exceeded|exhausted|reached)|out of (usage|requests|fast requests|premium requests))/i],
  // RESOURCE_EXHAUSTED is a provider's rate limit only beside a quota, a rate limit or a 429 in the same words: a server
  // out of memory says it too ("RESOURCE_EXHAUSTED: failed to allocate KV cache")
  ['rate', /\b(rate.?limit(ed)?\b|too many requests|resource.?exhausted(?=[\s\S]*\b(quota|rate.?limit|429)\b)|(?<=\b(quota|rate.?limit|429)\b[\s\S]*)resource.?exhausted|requests per (minute|second|hour))/i],
];

/**
 * Claude's limit types under the names the app shows, in one place for every reader of them (a turn's rate_limit_event,
 * a transcript's quota record, the live sign-in reading). seven_day_overage_included is the weekly allowance of Claude's
 * top model: Claude Code's own table of limit names calls it the "Fable limit" and the Claude app's usage card "Weekly ·
 * Fable" (read in the installed CLI, 2026-11-12). Until then the sign-in reader dropped it and the others called it
 * "overage-included models", so the tracker showed one unnamed bar for Claude.
 */
export const CLAUDE_WINDOW: Record<string, string> = { five_hour: '5-hour window', seven_day: 'weekly window', seven_day_overage_included: 'weekly window (Fable)', seven_day_opus: 'weekly window (Opus)', seven_day_sonnet: 'weekly window (Sonnet)', overage: 'extra usage' };

const bounded = (s: string | undefined, max = LIMIT_WORDS_MAX) => { const t = s?.replace(/\s+/g, ' ').trim(); return t ? (t.length > max ? `${t.slice(0, max - 1)}…` : t) : undefined; };
const epochIso = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? new Date(v < 1e12 ? v * 1000 : v).toISOString() : undefined);

/** The runtime key a session runs as (Local counts twice). */
export const limitRuntime = (provider: Backend, localRuntime?: LocalRuntime): RuntimeKey => (provider === 'local' ? `local-${localRuntime ?? 'strata'}` : provider);
export const providerOfRuntime = (runtime: RuntimeKey): Backend => (runtime.startsWith('local-') ? 'local' : runtime as Backend);
export const localOfRuntime = (runtime: RuntimeKey): LocalRuntime | undefined => (runtime === 'local-hermes' ? 'hermes' : runtime === 'local-strata' ? 'strata' : undefined);
/** A runtime's name in this file's sentences ("Claude", "Local · Strata"). */
export const runtimeName = (runtime: RuntimeKey): string => (runtime === 'local-strata' ? 'Local · Strata' : runtime === 'local-hermes' ? 'Local · Hermes' : RUNTIME_NAME[runtime as Backend]);

export interface RecognizeInput {
  runtime: RuntimeKey;
  state: 'finished' | 'failed' | 'interrupted' | 'unknown';
  /** The turn's error as the adapter wrote it: read for words only when the signal carries none of its own. */
  error?: string;
  signal?: TurnSignal;
  /** The runtime's provider's usage reading at this moment, when it shows a window used up. */
  reading?: ExhaustedReading;
  now?: number;
}

/** Recognise a limit in a turn's end, or undefined: an unrecognised failure stays the failure it is. */
export function recognizeLimit(input: RecognizeInput): LimitFinding | undefined {
  if (input.state !== 'failed' && input.state !== 'unknown') return undefined;
  const sig = input.signal ?? {};
  const now = input.now ?? Date.now();
  const words = bounded(sig.words ?? input.error);
  const base = { version: 1 as const, runtime: input.runtime, outcome: input.state, observedAt: new Date(now).toISOString(), ...(words ? { words } : {}) };
  const code = sig.code?.trim().toLowerCase().slice(0, 80);
  const rl = sig.rateLimit;
  // a window reported rejected while extra usage serves it (overage allowed) is not a block: the request was served
  const rejected = rl?.status === 'rejected' && !OVERAGE_SERVES.has(rl.overageStatus ?? '');
  // an account's limit report decides only for a failure that names nothing else of its own (GENERIC_CODES)
  const unnamed = !code || GENERIC_CODES.has(code);
  const fromRateLimit = rejected ? { ...(rl?.type && CLAUDE_WINDOW[rl.type] ? { window: CLAUDE_WINDOW[rl.type] } : {}), ...(epochIso(rl?.resetsAt) ? { resetsAt: epochIso(rl?.resetsAt) } : {}) } : {};
  let found: LimitFinding | undefined;
  // a code that names something else decides: never a limit, whatever the words say
  if (code && OTHER_CODES.has(code)) return undefined;
  if (code && CONTEXT_CODES.has(code)) found = { ...base, kind: 'context', basis: 'code', evidence: `its error code ${sig.code}` };
  else if (sig.terminalReason && CONTEXT_TERMINAL.has(sig.terminalReason)) found = { ...base, kind: 'context', basis: 'code', evidence: `its stop reason ${sig.terminalReason}` };
  else if (code && USAGE_CODES.has(code)) found = { ...base, kind: 'usage', basis: 'code', evidence: `its error code ${sig.code}` };
  else if (code && BILLING_CODES.has(code)) found = { ...base, kind: 'billing', basis: 'code', evidence: `its error code ${sig.code}` };
  else if (code && RATE_CODES.has(code)) found = rejected ? { ...base, kind: 'usage', basis: 'code', evidence: `its error code ${sig.code}, with its limit report saying the ${fromRateLimit.window ?? 'current window'} is used up`, ...fromRateLimit } : { ...base, kind: 'rate', basis: 'code', evidence: `its error code ${sig.code}` };
  else if (sig.reachedType && unnamed) found = { ...base, kind: 'usage', basis: 'code', evidence: `its limit report (limit reached: ${sig.reachedType.slice(0, 40)})` };
  else if (sig.httpStatus === 429) found = rejected ? { ...base, kind: 'usage', basis: 'code', evidence: 'HTTP 429, with its limit report saying the window is used up', ...fromRateLimit } : { ...base, kind: 'rate', basis: 'code', evidence: 'HTTP 429 (too many requests)' };
  else if (sig.httpStatus === 402) found = { ...base, kind: 'billing', basis: 'code', evidence: 'HTTP 402 (payment required)' };
  else if (rejected && unnamed && input.runtime === 'claude') found = { ...base, kind: 'usage', basis: 'code', evidence: `its limit report saying the ${fromRateLimit.window ?? 'current window'} is used up`, ...fromRateLimit };
  if (!found && words) {
    for (const [kind, re] of WORDS) {
      const m = re.exec(words);
      if (m) { found = { ...base, kind, basis: 'words', evidence: `its words "${m[0].trim()}"` }; break; }
    }
  }
  if (!found && input.reading) {
    const r = input.reading;
    return { ...base, kind: 'usage', basis: 'reading', evidence: `${r.source} shows the ${r.window} at ${r.usedPercent ?? 100}%`, window: r.window, ...(r.resetsAt ? { resetsAt: r.resetsAt, resetSource: r.source } : {}) };
  }
  if (!found) return undefined;
  // Claude's older wording carries its reset as epoch seconds after a bar ("usage limit reached|1731600000")
  if (!found.resetsAt && words) { const m = /limit reached\|(\d{10,13})/i.exec(words); if (m) found.resetsAt = epochIso(Number(m[1])); }
  // a usage or rate limit without a reset of its own takes the account's reading's, said as such
  if (found.kind !== 'context' && found.kind !== 'billing' && input.reading) {
    if (!found.window) found.window = input.reading.window;
    if (!found.resetsAt && input.reading.resetsAt) { found.resetsAt = input.reading.resetsAt; found.resetSource = input.reading.source; }
  }
  return found;
}

/**
 * The window of a provider's usage row that is used up now, if any: a 5-hour or weekly window of a fresh reading at 100%
 * or more, or reported rejected, whose reset has not passed. Per-model windows (Claude's Opus or Sonnet week) and extra
 * usage are left out: one of them used up does not stop every model.
 */
export function exhaustedReading(providers: readonly ProviderUsage[] | undefined, provider: string, now = Date.now()): ExhaustedReading | undefined {
  const row = providers?.find((p) => p.provider === provider);
  if (!row || row.state !== 'observed') return undefined;
  for (const w of row.windows) {
    if (w.kind !== 'five-hour' && w.kind !== 'weekly') continue;
    if (w.name.includes('(') && !/\((primary|secondary)\)/.test(w.name)) continue;
    const at = w.observedAt ?? row.observedAt;
    if (!at || now - Date.parse(at) > STALE_MS) continue;
    if (w.resetsAt && Date.parse(w.resetsAt) <= now) continue;
    // extra usage serves its requests (Claude's overage): used up, but the runtime still takes the task
    if (w.overage) continue;
    if ((w.usedPercent ?? 0) >= 100 || w.status === 'rejected') return { provider, window: w.name.replace(/\s*\((primary|secondary)\)$/, ''), ...(w.usedPercent !== undefined ? { usedPercent: w.usedPercent } : {}), ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}), source: `${RUNTIME_NAME[provider as Backend] ?? provider}'s usage reading (${w.source ?? row.source})`, observedAt: at };
  }
  return undefined;
}

/** A reset time as a time, in this PC's local time: "Thu 13 Nov, 14:00". Never a countdown. */
export function resetTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Whose limit it is, in words. */
function whose(runtime: RuntimeKey): string {
  if (runtime === 'local-hermes') return 'the model provider Hermes is set up with';
  if (runtime === 'local-strata') return 'the local model server';
  return `the ${runtimeName(runtime)} account signed in on this PC`;
}

/**
 * The reset line when Agentic OS read no reset time. The provider's own words may still give one ("Try again at 3:05
 * PM"), so when they are quoted it says that Agentic OS could not read one and points to them, never that none was given.
 */
export function noReset(f: Pick<LimitFinding, 'words'>): string {
  return f.words ? 'Lattice Aspect couldn’t find a reset time. The message quoted here may give one.' : 'No reset time was given.';
}

/** The finding as the conversation and the attention item say it: a title, the detail, and the reset line. */
export function limitWords(f: LimitFinding, opts: { name?: string; now?: number } = {}): { title: string; detail: string; reset?: string } {
  const name = opts.name ?? runtimeName(f.runtime);
  const now = opts.now ?? Date.now();
  const window = f.window ? ` (${f.window})` : '';
  const unknown = f.outcome === 'unknown' ? ' It isn\'t known whether it changed anything before it stopped.' : '';
  const title = f.kind === 'context' ? `${name} stopped: this conversation is too long for its model`
    : f.basis === 'reading' ? `${name} stopped, and its usage reading shows the limit reached`
    : f.kind === 'usage' ? `${name} stopped at its usage limit`
    : f.kind === 'billing' ? `${name} stopped at a billing limit`
    : `${name} stopped at a rate limit`;
  const detail = f.kind === 'context' ? `The conversation has grown longer than the model's context window. Waiting won't change that. A new conversation given a summary of this one can carry on.${unknown}`
    : f.basis === 'reading' ? `The reply failed, and ${f.evidence}. The failure itself doesn't look like a limit.${unknown}`
    : f.kind === 'usage' ? `The usage limit of ${whose(f.runtime)} is used up${window}.${unknown}`
    : f.kind === 'billing' ? `${whose(f.runtime).replace(/^the/, 'The')} has no credit left for this, or its billing allows no more.${unknown}`
    : `The provider of ${whose(f.runtime)} is refusing more requests for now${window}.${unknown}`;
  if (f.kind === 'context') return { title, detail };
  if (!f.resetsAt) return { title, detail, reset: f.kind === 'billing' ? undefined : noReset(f) };
  const passed = Date.parse(f.resetsAt) <= now;
  return { title, detail, reset: `${passed ? 'It reset' : 'It resets'} ${resetTime(f.resetsAt)}${f.resetSource ? `, from ${f.resetSource}` : ''}.${passed ? ' You can carry on in this conversation.' : ''}` };
}

/**
 * One runtime the carry-on offer names (GET /api/managed/sessions/:id/carry-on): whether it can take the task on this PC
 * now, why not when it cannot, and one sentence on what will happen and what it will be given.
 */
export interface CarryOnChoice {
  runtime: RuntimeKey;
  provider: Backend;
  localRuntime?: LocalRuntime;
  label: string;
  available: boolean;
  /** Why it cannot take it now (not found, not signed in, its own usage used up, the one that stopped). */
  why?: string;
  signedIn?: 'yes' | 'unknown' | 'not-needed';
  sentence: string;
  /** The most handoff text, in characters, it is given (BODY_MAX, less for a local model with a small window). */
  budget: number;
}

/** The offer for one conversation that stopped at a limit: the finding, the choices, and a draft for the chosen one. */
export interface CarryOnOffer {
  sessionId: string;
  key: string;
  title: string;
  provider: Backend;
  actionId: string;
  finding: LimitFinding;
  /** The stopped conversation's permissions (role, files, network, approvals), for "the same permissions": applied only
   * when the owner chooses it in the dialog, and settled there onto what the other runtime can enforce. */
  sourcePermissions: Pick<ManagedConfig, 'policy' | 'role' | 'access' | 'network' | 'domains' | 'locations' | 'approvals'>;
  choices: CarryOnChoice[];
  /** When no runtime can take it now: what to do instead (the reset time, carrying on here then). */
  none?: string;
  /** Said before the owner chooses: the outbox is off or read-only, so a hand-over cannot be prepared and none is made. */
  outboxOff?: string;
  draft?: { runtime: RuntimeKey; text: string; budget: number; facts: Array<{ text: string; basis: 'verified' | 'transcript'; source: string }>; warnings: string[]; tree?: string; objective: string };
  checkedAt: string;
}

/** Where the finding came from, in one line: the basis and what was matched. */
export function limitEvidence(f: LimitFinding): string {
  return f.basis === 'reading' ? `From ${f.evidence}.` : `Recognised from ${f.evidence}${f.basis === 'words' ? ', in the provider\'s own words' : ', as the runtime reported it'}.`;
}
