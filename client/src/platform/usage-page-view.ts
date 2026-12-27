import { allowanceWindow, NO_USAGE_SOURCE, type ConnectedAgentUsage, type ConnectedUsageReport, type CrewUsageWindow } from '@shared/platform';
import { paceClaim, stampText, windowKey, type UsageHistoryReport, type UsageSwitchOn } from '@shared/usage-pace';
import { cliFailedTodo, readingVia, type StoredSignInProvider, type StoredSignInReport, type StoredSignInStatus, type UsageAnswerBucket, type UsageAnswerShape } from '@shared/usage-signin';
import type { Backend } from '@shared/unified';
import { creditsAmount } from '@shared/usage-credits';
import { agoText, creditsWaiting, localDetail, localOf, localWarning, NO_QUOTA, payingNow, poolName, readingNow, resetPassed, serverWord, usedOf, windowLabel, windowView, type Tone } from './usage-view';
import { switchOnFor } from './usage-pace-view';

/**
 * The Usage panel's cards (2026-11-19), put into words: one card per connected runtime or agent, from the same three
 * reports the navigation reads (GET /api/platform/usage/connected, /history and /signin). Each card leads with what is left
 * of the window that has the least left, says which window that is and when it starts over, its pace, then one compact row
 * per window. A card with no figure says plainly which kind it is (a reading that is off, one that failed, one with nothing
 * to read, one not asked yet, a provider that reports nothing, a local model with no quota) and what to do about it.
 * Pure functions of the reports and the time now, so the panel and its tests read alike. Every figure is the provider's
 * own: nothing here estimates a figure, and the pace is always called an estimate.
 */

/** ok and stale: a figure; credits: a limit is used up and credits pay; reset: the window started over since it was read; local: a local model (no quota); the rest
 * have no figure and say why. */
export type CardState = 'ok' | 'credits' | 'stale' | 'reset' | 'local' | 'waiting' | 'paused' | 'off' | 'failed' | 'skipped' | 'none';
/** quiet: plain words. ok, warn, error: green, amber and red, only where they signal something. */
export type Signal = 'quiet' | 'ok' | 'warn' | 'error';

export interface CardWindow {
  key: string;
  /** "Weekly", "5-hour", "Weekly (Fable)", "Billing period", "Auto usage". */
  name: string;
  /** What is left, 0 to 100; undefined draws no fill. */
  left?: number;
  /** "86% left", "<1% left", "unknown", or the provider's word when it gave no figure. */
  figure: string;
  tone: Tone;
  /** "4 d 1 h", "reset" once it has passed, or nothing when no reset time was reported. */
  countdown?: string;
  stale: boolean;
  /** The row as one sentence, for its spoken value and tooltip. */
  sentence: string;
}

export interface CardNote {
  tone: Signal;
  /** What is true now: when it was read, or why there is no figure. */
  text: string;
  /** What to do about it, when there is something to do. */
  todo?: string;
}

export interface UsageCard {
  id: string;
  name: string;
  /** The runtime whose mark the card wears; none for an agent connected only through the gateway. */
  mark?: Backend;
  /** The plan the provider or the tool's sign-in named: "Max", "Prolite". */
  plan?: string;
  state: CardState;
  /** The big figure: "83%" with unit "left"; or a few words when there is none ("No quota", "Reading off"). */
  headline: string;
  unit?: string;
  left?: number;
  tone: Tone;
  /** The line under the figure: which window it is and when it starts over. */
  sub?: string;
  pace?: { text: string; tone: Signal };
  windows: CardWindow[];
  note?: CardNote;
  /** A card with no figure: when it was read or last asked, for the card's foot (its explanation sits under the headline). */
  stamp?: string;
  /** A reading that is off and can be switched on another way: the exact text to paste or the config key. */
  switchOn?: UsageSwitchOn;
  /** Offer to open Settings (a reading switched on there). */
  settings?: boolean;
  /** A local model's server: its state as a word with a signal, the model and window, and the amber line. */
  local?: { word: string; tone: Signal; detail?: string; warn?: string };
  /** Everything, for the card's tooltip: the source, whose allowance it is and the reader's notes. */
  title: string;
  /** What the provider's last answer held, in plain words, for a reading that keeps its structure (Antigravity's):
   * closed on the card until it is opened. */
  answer?: AnswerView;
}

/** A provider's last answer as the card says it: a heading, one line on what it is, then one line per fact. */
export interface AnswerView {
  title: string;
  about: string;
  lines: string[];
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The runtimes in the order the app lists them; agents with no runtime mark after them, local models last. */
const MARK_ORDER: readonly Backend[] = ['claude', 'codex', 'antigravity', 'grok'];
const MARKS: Record<string, Backend> = { claude: 'claude', orion: 'claude', codex: 'codex', kepler: 'codex', antigravity: 'antigravity', nebula: 'antigravity', grok: 'grok', 'grok-cli': 'grok', nova: 'grok' };
const SIGN_IN: Partial<Record<Backend, StoredSignInProvider>> = { claude: 'claude', codex: 'codex', antigravity: 'antigravity', grok: 'grok' };
/** The service's few words for a reading switched off (server/platform/usage.ts). */
const OFF_BRIEF = /^off\b/;
const FAILED_NOTE = /^The live reading\b.*\bfailed\b/;

/** The runtime a usage row stands for: its own id, a crew member's, or a local server's ("local", "local-<id>"). */
export function markOf(id: string): Backend | undefined {
  if (id === 'local' || id.startsWith('local-')) return 'local';
  return MARKS[id];
}

/** The plan named in the reader's notes ("Plan named in Claude Code's sign-in: max.", "Plan reported by Codex: prolite."). */
export function planOf(notes: readonly string[]): string | undefined {
  for (const n of notes) {
    const m = /^Plan (?:named in .{1,60}? sign-in|reported by [^:]{1,40}): ([^.]{1,40})\.?$/.exec(n);
    if (m) {
      const p = m[1]!.trim();
      return p.charAt(0).toUpperCase() + p.slice(1);
    }
  }
  return undefined;
}

/** How long until a time ahead, compact for a row: "4 d 1 h", "5 h 12 min", "42 min", "under a minute". */
export function countdownText(diff: number): string {
  if (diff < MIN) return 'under a minute';
  const d = Math.floor(diff / DAY), h = Math.floor((diff % DAY) / HOUR), m = Math.floor((diff % HOUR) / MIN);
  if (d) return h ? `${d} d ${h} h` : `${d} d`;
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  return `${m} min`;
}

/** "resets Mon 23:00, in 4 d 1 h"; "reset at Mon 17 Nov, 23:00" once passed; nothing without a reported reset. */
export function resetWords(iso: string | undefined, now: number): string | undefined {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return undefined;
  return at > now ? `resets ${stampText(at, now)}, in ${countdownText(at - now)}` : `reset at ${stampText(at, now)}`;
}

/**
 * The windows a card shows as rows: the weekly and 5-hour ones, the window standing in for a weekly one (shared/platform.ts,
 * allowanceWindow), and pools of a known length (Cursor's, Antigravity's by model). A window of another meaning (Claude's
 * extra usage, a spend limit: no length) is not a limit to run out of and stays in the tooltip's notes. Only a window with
 * something to say: a figure, the provider's word, or a reset since the reading.
 */
export function quotaWindows(windows: readonly CrewUsageWindow[]): CrewUsageWindow[] {
  const period = allowanceWindow(windows);
  return windows.filter((w) => (w.kind !== 'other' || w === period || typeof w.windowMinutes === 'number') && (usedOf(w) !== undefined || !!w.status || w.resetSinceReading));
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "6 h", "90 min": a stale limit in words. */
function spanText(ms: number): string {
  return ms < 90 * MIN ? `${Math.round(ms / MIN)} min` : ms < 48 * HOUR ? `${Math.round(ms / HOUR)} h` : `${Math.round(ms / DAY)} days`;
}

type WindowPace = { estimate: true; claim: string; readings: number; warn: boolean } | { estimate: false; reason?: string };

/** One window's pace from the kept readings: an estimate, or why there is none (no reason: it reset since the reading). */
function windowPace(history: UsageHistoryReport, provider: string, label: string, now: number): WindowPace {
  const w = history.providers.find((p) => p.provider === provider)?.windows.find((x) => x.key === windowKey(label));
  if (!w?.latest) return { estimate: false, reason: 'no readings of this window are kept' };
  if (w.pace.state === 'reset') return { estimate: false };
  if (w.pace.state === 'not-enough') return { estimate: false, reason: w.pace.reason ?? 'too few readings' };
  const claim = paceClaim(w.pace, now, w.kind);
  // a pace that runs out before the reset is a warning; every other estimate is plain words
  return claim ? { estimate: true, claim, readings: w.pace.readings, warn: !!w.pace.fullAt } : { estimate: false };
}

/**
 * The card's pace line, always called an estimate: the headline window's own when it has one; else another window's of
 * the same runtime (the one with the least left first), named, so a 5-hour headline with no kept readings still shows the
 * weekly window's estimate; "no pace yet" only when no window of the runtime has an estimate.
 */
export function cardPace(history: UsageHistoryReport | undefined, provider: string | undefined, head: CrewUsageWindow, others: readonly CrewUsageWindow[], now: number): UsageCard['pace'] {
  if (!history || !provider) return undefined;
  const own = windowPace(history, provider, head.label, now);
  if (own.estimate) return { text: `${cap(own.claim)} (estimate from ${own.readings} readings)`, tone: own.warn ? 'warn' : 'quiet' };
  const rest = others.filter((w) => w !== head).map((w) => ({ w, left: usedOf(w) === undefined ? Infinity : 100 - usedOf(w)! })).sort((a, b) => a.left - b.left);
  for (const { w } of rest) {
    const p = windowPace(history, provider, w.label, now);
    if (p.estimate) return { text: `${windowLabel(w)}: ${p.claim} (estimate from ${p.readings} readings)`, tone: p.warn ? 'warn' : 'quiet' };
  }
  return own.reason ? { text: `No pace yet: ${own.reason}`, tone: 'quiet' } : undefined;
}

function cardWindow(w: CrewUsageWindow, now: number, opts: Parameters<typeof windowView>[2]): CardWindow {
  const v = windowView(w, now, opts);
  const passed = resetPassed(w, now);
  const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  const countdown = passed ? 'reset' : Number.isFinite(at) ? countdownText(at - now) : undefined;
  const figure = passed ? 'unknown' : v.leftText;
  const said = [`${poolName(w)}: ${passed ? 'reset since the last reading, current use unknown' : figure}`, passed ? undefined : resetWords(w.resetsAt, now), v.stale ? `stale${v.seenText ? `, read ${v.seenText}` : ''}` : undefined];
  return { key: `${w.kind}:${w.label}`, name: poolName(w), ...(v.left !== undefined ? { left: v.left } : {}), figure, tone: v.tone, ...(countdown ? { countdown } : {}), stale: v.stale, sentence: said.filter(Boolean).join(' · ') };
}

/** The sign-in reading for a row's runtime, when the app has one. */
function signInOf(report: StoredSignInReport | undefined, mark: Backend | undefined): StoredSignInStatus | undefined {
  const provider = mark ? SIGN_IN[mark] : undefined;
  return provider ? report?.providers.find((p) => p.provider === provider) : undefined;
}

/** One pool of an answer in words: "gemini-weekly (weekly, share given)". */
function bucketWords(b: UsageAnswerBucket): string {
  const facts = [b.window ?? 'no length said', b.share === 'fraction' ? 'share given' : b.share === 'amount' ? 'an amount given, no share' : 'no share given', b.reset ? undefined : 'no reset time', b.disabled ? 'switched off for this plan' : undefined];
  return `${b.id ?? 'a pool whose id is not shown'} (${facts.filter(Boolean).join(', ')})`;
}

/**
 * What a provider's last answer held, in plain words (2026-11-24; shared/usage-signin.ts, UsageAnswerShape): each request
 * of the reading and how it was answered, each group with its pools, the answer's field names, and the reader's own notes
 * on that answer. It is here so the owner can read what the provider really sent without a tool, when a row is not what
 * the provider's own app shows. Structure only: the shape holds no figure and nothing of the account.
 */
export function answerView(shape: UsageAnswerShape, s: Pick<StoredSignInStatus, 'tool' | 'company'>, notes: readonly string[], now: number): AnswerView {
  const lines: string[] = [];
  for (const k of shape.asks) lines.push(`Asked ${k.host}, ${k.as === 'identified' ? `naming ${s.tool}’s client` : `without naming ${s.tool}’s client`}: ${k.status ? `it answered ${k.status}` : 'nothing answered'}${k.ok ? '' : ', with no reading'}.`);
  if (!shape.groups.length) lines.push(shape.asks.some((k) => k.ok) ? 'The answer listed no pools.' : 'There was no answer to read.');
  for (const g of shape.groups) lines.push(`${g.loose ? 'Pools listed outside any group' : g.name ? `Group “${g.name}”` : 'A group with no name'}: ${g.buckets.length ? g.buckets.map(bucketWords).join('; ') : 'no pools'}.`);
  if (shape.fields.length) lines.push(`Fields at the top of the answer: ${shape.fields.join(', ')}.`);
  if (shape.unread.length) lines.push(`Fields the reader does not use: ${shape.unread.join(', ')}.`);
  if (shape.more) lines.push('More was in the answer than is listed here.');
  // the reader's own sentences about this answer (a pool it could not show, how it had to ask) start with the company
  for (const n of notes) if (n.startsWith(s.company) && !FAILED_NOTE.test(n)) lines.push(n);
  const when = agoText(shape.at, now);
  return { title: `What ${s.company}’s answer held`, about: `${when ? `Asked ${when}. ` : ''}Names and yes-or-no only: no sign-in, no account and no figure is kept.`, lines };
}

export function usageCard(a: ConnectedAgentUsage, report: Pick<ConnectedUsageReport, 'staleAfterMs'>, history: UsageHistoryReport | undefined, signIn: StoredSignInReport | undefined, now: number): UsageCard {
  const mark = markOf(a.id);
  const plan = planOf(a.notes);
  const seen = agoText(a.observedAt, now);
  const title = [a.name, plan ? `Plan: ${plan}` : undefined, creditsWaiting(a, now), `Source: ${a.source}`, a.scope ? `Scope: ${a.scope}` : undefined, ...a.notes].filter(Boolean).join('\n');
  // what the provider's last answer held, whatever the card's state: it says the most when the figure is not the expected one
  const kept = signInOf(signIn, mark);
  const answer = kept?.on && kept.answer ? answerView(kept.answer, kept, a.notes, now) : undefined;
  const base = { id: a.id, name: a.name, ...(mark ? { mark } : {}), ...(plan ? { plan } : {}), title, ...(answer ? { answer } : {}) };

  const local = localOf(a);
  if (local) {
    const state = local.kind === 'server' ? local.state : undefined;
    const tone: Signal = state === 'running' ? (local.contextShort ? 'warn' : 'ok') : state === 'failed' ? 'error' : state === 'starting' || state === 'stopping' ? 'warn' : 'quiet';
    const warn = localWarning(local, a.name), detail = localDetail(local);
    const word = local.kind === 'hermes' ? 'local runtime' : state ? serverWord(state) : 'not read yet';
    return { ...base, state: 'local', headline: cap(NO_QUOTA), tone: '', sub: 'A local model has no rate limit to run out of.', windows: [],
      local: { word, tone, ...(detail ? { detail } : {}), ...(warn ? { warn } : {}) }, stamp: seen ? `Server state read ${seen}` : 'Server state not read yet' };
  }

  const { state: reading, opts } = readingNow(a, report.staleAfterMs, now);
  const raw = quotaWindows(a.windows);
  const windows = raw.map((w) => cardWindow(w, now, opts));
  const s = signInOf(signIn, mark);
  const switchOn = switchOnFor(history, a.id);
  const tool = s?.tool ?? a.name;

  // the window with the least left heads the card (a weekly one wins a tie: it is the longer wait)
  let head: CrewUsageWindow | undefined;
  let headLeft = Infinity;
  raw.forEach((w, i) => {
    const left = windows[i]!.left;
    if (left === undefined) return;
    if (left < headLeft || (left === headLeft && w.kind === 'weekly' && head?.kind !== 'weekly')) { head = w; headLeft = left; }
  });

  if (head) {
    const hv = windowView(head, now, opts);
    const counted = windows.filter((w) => w.left !== undefined).length;
    const reset = resetWords(head.resetsAt, now) ?? 'reset time not reported';
    const stale = hv.stale || reading === 'stale';
    const failed = s?.on && s.state === 'failed';
    const limit = Number.isFinite(report.staleAfterMs) && report.staleAfterMs > 0 ? spanText(report.staleAfterMs) : undefined;
    let note: CardNote;
    if (failed) note = { tone: 'error', text: `The last ask failed ${agoText(s!.lastAttemptAt, now) ?? 'just now'}: ${s!.reason ?? 'no reason given'}`, todo: seen ? `The figure is the reading from ${seen}.` : undefined };
    else if (stale) note = { tone: 'warn', text: `Stale: read ${seen ?? 'at an unknown time'}${limit ? `, past the ${limit} limit` : ''}, so it may be out of date.`, todo: s && !s.on ? `Turn on live usage from ${tool} in Settings › Usage to read it again.` : `A new reading comes the next time ${a.name} reports one.` };
    else note = { tone: 'quiet', text: seen ? `Read ${seen}` : 'Read at an unknown time' };
    // a limit is used up and credits pay: the card leads with them, and the limits keep their rows below
    const paying = payingNow(a, now);
    if (paying) {
      const amount = creditsAmount(a.credits!), until = resetWords(paying.window.resetsAt, now);
      return { ...base, state: stale ? 'stale' : 'credits', headline: amount?.figure ?? paying.text, unit: amount ? `${amount.of ? `of ${amount.of} ` : ''}${amount.unit}` : '', tone: 'warm',
        sub: [amount ? paying.text : undefined, `${paying.limit} used up`, until].filter(Boolean).join(' · '), windows, note, ...(failed || (stale && s && !s.on) ? { settings: true } : {}) };
    }
    const pace = cardPace(history, mark && mark !== 'local' ? mark : a.id, head, raw.filter((w) => !resetPassed(w, now)), now);
    return { ...base, state: stale ? 'stale' : 'ok', headline: hv.leftText.replace(/ left$/, ''), unit: 'left', left: headLeft, tone: hv.tone,
      sub: `${windowLabel(head)}${counted > 1 ? ' has the least left' : ''} · ${reset}`, ...(pace ? { pace } : {}), windows, note, ...(failed || (stale && s && !s.on) ? { settings: true } : {}) };
  }

  // no figure: say which kind of no figure it is, and what to do
  const none = (state: CardState, headline: string, note: CardNote, extra: Partial<UsageCard> = {}): UsageCard => ({ ...base, state, headline, tone: '', windows, note, ...extra });
  if (raw.some((w) => resetPassed(w, now))) {
    return none('reset', 'Unknown', { tone: 'warn', text: 'Reset since the last reading: the current use is not known.', todo: s && !s.on ? `Turn on live usage from ${tool} in Settings › Usage to read it again.` : `A new reading comes the next time ${a.name} reports one.` }, { sub: 'The window started over after it was read.', ...(seen ? { stamp: `Read ${seen}` } : {}), ...(s && !s.on ? { settings: true } : {}) });
  }
  if (s?.on && s.state === 'failed') {
    const next = s.nextAt && Date.parse(s.nextAt) > now ? ` · asked again in ${countdownText(Date.parse(s.nextAt) - now)}` : '';
    // asked through the tool's own CLI (Claude): a lapsed sign-in is the CLI's to renew, so what is left is signing in
    return none('failed', 'Reading failed', { tone: 'error', text: s.reason ?? 'The ask gave no reading.', ...(s.via === 'cli' ? { todo: cliFailedTodo(tool) } : {}) }, { settings: true, stamp: `Last asked ${agoText(s.lastAttemptAt, now) ?? 'just now'}${next}` });
  }
  if (s?.on && s.state === 'waiting') return none('waiting', 'Not read yet', { tone: 'quiet', text: 'Live usage is on and the first reading comes within a minute.' });
  if (s?.on && s.state === 'paused') return none('paused', 'Paused', { tone: 'quiet', text: s.reason ?? 'Lattice Aspect is paused, so nothing is asked until the pause is released.', todo: 'Release the pause to read it again.' });
  if (s?.on && s.state === 'skipped') return none('skipped', 'Not read', { tone: 'quiet', text: s.reason ?? a.notes[0] ?? 'There is nothing to read for now.' });
  if ((a.brief && OFF_BRIEF.test(a.brief)) || (s && !s.on) || switchOn) {
    const text = s ? `Live usage from ${tool} through ${readingVia(s)} is off, so nothing is read.` : (a.notes[0] ?? 'This reading is off.');
    // A second Settings hint repeats the action above it. Keep distinct advanced
    // instructions (a configuration entry or a missing account route).
    const alternative = switchOn && (!s || switchOn.paste || switchOn.configKey);
    return none('off', 'Reading off', { tone: 'quiet', text, todo: s ? 'Turn it on in Settings › Usage. The first reading comes within a minute.' : undefined }, { ...(alternative ? { switchOn } : {}), ...(s ? { settings: true } : {}) });
  }
  if (FAILED_NOTE.test(a.notes[0] ?? '')) return none('failed', 'Reading failed', { tone: 'error', text: a.notes[0]! });
  if (a.brief) return none('skipped', 'Not read', { tone: 'quiet', text: a.notes[0] ?? a.brief });
  if (a.source === NO_USAGE_SOURCE || !a.observedAt) {
    return none('none', 'No usage reported', { tone: 'quiet', text: a.notes[0] ?? `${a.name} reports no usage or reset times to this PC.` });
  }
  return none('none', 'No figure', { tone: 'quiet', text: a.notes[0] ?? `${a.name} reported no window this page can show.` }, seen ? { stamp: `Last report ${seen}` } : {});
}

/** A row this page gives a card: a runtime whose provider has rate limits to report. An agent with no runtime of its own
 * (ChatGPT, which reports no usage to this PC) and a local model (no quota) get none (the owner, 2026-11-19); Activity below still counts a local model's tokens. */
export function hasLimits(a: Pick<ConnectedAgentUsage, 'id'>): boolean {
  const m = markOf(a.id);
  return !!m && m !== 'local';
}

/** The cards, the runtimes in the app's order: only rows with rate limits to report (hasLimits). */
export function usageCards(report: ConnectedUsageReport | undefined, history: UsageHistoryReport | undefined, signIn: StoredSignInReport | undefined, now: number): UsageCard[] {
  if (!report) return [];
  const rank = (a: ConnectedAgentUsage) => {
    const m = markOf(a.id);
    return m === 'local' ? MARK_ORDER.length + 1 : m ? MARK_ORDER.indexOf(m) : MARK_ORDER.length;
  };
  return report.agents
    .filter(hasLimits)
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
    .map(({ a }) => usageCard(a, report, history, signIn, now));
}
