import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BILLING_PERIOD_WINDOW, NO_USAGE_SOURCE, type ConnectedAgentUsage, type ConnectedUsageReport, type CrewUsageWindow } from '@shared/platform';
import type { UsageHistoryReport, UsageProviderHistory } from '@shared/usage-pace';
import type { StoredSignInReport, StoredSignInStatus, UsageAnswerShape } from '@shared/usage-signin';
import { answerView, countdownText, markOf, planOf, quotaWindows, usageCard, usageCards, type UsageCard } from '../usage-page-view';
import { UsageView } from '../UsagePage';

/**
 * The Usage panel's cards (2026-11-19): one per connected runtime, each leading with what is left of the window that has
 * the least left, and a card with no figure saying which kind of no figure it is and what to do. Fixture reports shaped as
 * the service answers GET /api/platform/usage/connected, /history?days=0 and /signin.
 */
const NOW = Date.parse('2026-11-19T12:00:00.000Z');
const MIN = 60_000, H = 60 * MIN, D = 24 * H;
const iso = (t: number) => new Date(t).toISOString();
const LIVE_CLAUDE = "Claude Code's own sign-in on this PC, asked live of api.anthropic.com";

const win = (w: Partial<CrewUsageWindow> & Pick<CrewUsageWindow, 'kind' | 'label'>): CrewUsageWindow => ({ resetSinceReading: false, ...w });
const agent = (id: string, name: string, over: Partial<ConnectedAgentUsage> = {}): ConnectedAgentUsage => ({ id, name, state: 'unknown', source: NO_USAGE_SOURCE, windows: [], notes: [], ...over });
const report = (...agents: ConnectedAgentUsage[]): ConnectedUsageReport => ({ checkedAt: iso(NOW), staleAfterMs: 6 * H, agents });
const status = (provider: StoredSignInStatus['provider'], tool: string, over: Partial<StoredSignInStatus>): StoredSignInStatus => ({ provider, tool, company: 'x', on: true, state: 'ok', explain: 'x', ...over });
const signIn = (...providers: StoredSignInStatus[]): StoredSignInReport => ({ checkedAt: iso(NOW), providers });

// Claude: 14% used of the week, 17% of its Fable week, read a minute ago through its own sign-in
const seen = iso(NOW - MIN);
const weekly = win({ kind: 'weekly', label: 'weekly window', usedPercent: 14, remainingPercent: 86, resetsAt: iso(NOW + 4 * D + H), observedAt: seen });
const fable = win({ kind: 'weekly', label: 'weekly window (Fable)', usedPercent: 17, remainingPercent: 83, resetsAt: iso(NOW + 4 * D + H), observedAt: seen });
const fiveHour = win({ kind: 'five-hour', label: '5-hour window', usedPercent: 5, remainingPercent: 95, resetsAt: iso(NOW + 3 * H + 12 * MIN), observedAt: seen });
const extra = win({ kind: 'other', label: 'extra usage', usedPercent: 0, remainingPercent: 100, observedAt: seen });
const CLAUDE = agent('claude', 'Claude', { state: 'observed', source: LIVE_CLAUDE, observedAt: seen, weekly, windows: [weekly, fable, fiveHour, extra], notes: ["Plan named in Claude Code's sign-in: max."] });
// Codex near its limit: 93% used
const codexWeekly = win({ kind: 'weekly', label: 'weekly window (primary)', usedPercent: 93, remainingPercent: 7, resetsAt: iso(NOW + 2 * D), observedAt: seen });
const CODEX_HOT = agent('codex', 'Codex', { state: 'observed', source: 'Codex rollout', observedAt: seen, weekly: codexWeekly, windows: [codexWeekly], notes: ['Plan reported by Codex: prolite.'] });
// Grok: its billing period read nine hours ago (the stale limit is six)
const grokSeen = iso(NOW - 9 * H);
const billing = win({ kind: 'other', label: BILLING_PERIOD_WINDOW, usedPercent: 42, remainingPercent: 58, resetsAt: iso(NOW + 11 * D), observedAt: grokSeen });
const GROK_STALE = agent('grok', 'Grok', { state: 'observed', source: "Grok CLI's own sign-in", observedAt: grokSeen, windows: [billing] });
// Cursor: its live reading is switched off; Antigravity: on, and the last ask failed
const GROK_OFF = agent('grok', 'Grok CLI', { notes: ["Grok CLI's live usage through its own sign-in is off. It can be turned on in Settings."], brief: 'off · turn on in Settings' });
const GEMINI_FAILED = agent('antigravity', 'Antigravity', { source: "Antigravity's own sign-in", notes: ["The live reading through Antigravity's own sign-in failed 2 minutes ago: Google answered 401."] });
const LOCAL = agent('local', 'Local · Strata', { state: 'observed', observedAt: iso(NOW - 30_000), source: 'Strata at 127.0.0.1:8080', local: { kind: 'server', endpoint: 'strata', state: 'running', model: 'qwen3-8b', context: 262144, contextTokens: 262144 }, notes: ['local · no quota'] });
const AURA = agent('aura', 'ChatGPT (Aura)', { notes: ['ChatGPT reports no usage or reset times to this PC.'] });

const SIGNIN = signIn(
  status('claude', 'Claude Code', { lastReadingAt: seen }),
  status('codex', 'Codex', { lastReadingAt: seen }),
  status('grok', 'Grok CLI', { lastReadingAt: grokSeen }),
  status('antigravity', 'Antigravity', { state: 'failed', lastAttemptAt: iso(NOW - 2 * MIN), reason: 'Google answered 401.', nextAt: iso(NOW + 3 * MIN) }),
);

const claudeHistory = (readings: number): UsageProviderHistory => ({
  provider: 'claude', name: 'Claude', state: 'observed',
  windows: [{ key: 'weekly window (fable)', kind: 'weekly', label: 'weekly window (Fable)', latest: { at: seen, usedPercent: 17, resetsAt: fable.resetsAt, source: 'fixture' }, paceText: '',
    pace: readings >= 3 ? { state: 'estimate', readings, newestAt: seen, usedPercent: 17, resetsAt: fable.resetsAt, ratePerHour: 0.1, endPercent: 27 } : { state: 'not-enough', readings, newestAt: seen, usedPercent: 17, reason: `${readings} reading${readings === 1 ? '' : 's'} in this window, 3 needed` } }],
});
const history = (...providers: UsageProviderHistory[]): UsageHistoryReport => ({ schemaVersion: 1, checkedAt: iso(NOW), keepDays: 60, staleAfterMs: 6 * H, providers });

const card = (a: ConnectedAgentUsage, h?: UsageHistoryReport, s: StoredSignInReport = SIGNIN): UsageCard => usageCard(a, report(a), h, s, NOW);

describe('the words the cards are made of', () => {
  it('reads the plan from the reader’s note', () => {
    expect(planOf(["Plan named in Claude Code's sign-in: max."])).toBe('Max');
    expect(planOf(['Plan reported by Codex: prolite.'])).toBe('Prolite');
    expect(planOf(['Plan reported by xAI: SuperGrok.'])).toBe('SuperGrok');
    expect(planOf(['ChatGPT reports no usage or reset times to this PC.'])).toBeUndefined();
  });
  it('counts down compactly', () => {
    expect(countdownText(4 * D + H + 5 * MIN)).toBe('4 d 1 h');
    expect(countdownText(2 * D)).toBe('2 d');
    expect(countdownText(5 * H + 12 * MIN)).toBe('5 h 12 min');
    expect(countdownText(42 * MIN)).toBe('42 min');
    expect(countdownText(20_000)).toBe('under a minute');
  });
  it('knows each runtime’s mark, crew callsigns and local servers included', () => {
    expect(['claude', 'codex', 'antigravity', 'grok', 'cursor', 'local', 'local-hermes', 'kepler', 'nova', 'aura'].map(markOf)).toEqual(['claude', 'codex', 'antigravity', 'grok', undefined, 'local', 'local', 'codex', 'grok', undefined]);
  });
  it('shows only windows that are limits: never one of no known length such as extra usage', () => {
    expect(quotaWindows(CLAUDE.windows).map((w) => w.label)).toEqual(['weekly window', 'weekly window (Fable)', '5-hour window']);
    expect(quotaWindows(GROK_STALE.windows).map((w) => w.label)).toEqual([BILLING_PERIOD_WINDOW]);
  });
});

describe('a card with a figure', () => {
  it('leads with the window that has the least left, its reset and countdown, then one row per window', () => {
    const c = card(CLAUDE);
    expect(c).toMatchObject({ state: 'ok', mark: 'claude', plan: 'Max', headline: '83%', unit: 'left', left: 83, tone: '' });
    expect(c.sub).toMatch(/^Weekly window \(Fable\) has the least left · resets .+, in 4 d 1 h$/);
    expect(c.windows.map((w) => [w.name, w.figure, w.countdown])).toEqual([['Weekly', '86% left', '4 d 1 h'], ['Weekly (Fable)', '83% left', '4 d 1 h'], ['5-hour', '95% left', '3 h 12 min']]);
    expect(c.note).toEqual({ tone: 'quiet', text: 'Read 1m ago' });
    expect(c.settings).toBeUndefined();
  });
  it('gives the pace of that window as an estimate, or says why there is none yet', () => {
    expect(card(CLAUDE, history(claudeHistory(5))).pace).toEqual({ text: 'On track to finish the week with about 75% left (estimate from 5 readings)', tone: 'quiet' });
    expect(card(CLAUDE, history(claudeHistory(1))).pace).toEqual({ text: 'No pace yet: 1 reading in this window, 3 needed', tone: 'quiet' });
    expect(card(CLAUDE).pace).toBeUndefined();
  });
  it('shows another window’s estimate, named, when the headline window has none, and "no pace yet" only when none has one', () => {
    const busy = win({ kind: 'five-hour', label: '5-hour window', usedPercent: 30, remainingPercent: 70, resetsAt: iso(NOW + 2 * H), observedAt: seen });
    const claude = { ...CLAUDE, windows: [weekly, fable, busy] };
    const c = card(claude, history(claudeHistory(5)));
    expect(c.sub).toMatch(/^5-hour window has the least left/);
    expect(c.pace).toEqual({ text: 'Weekly window (Fable): on track to finish the week with about 75% left (estimate from 5 readings)', tone: 'quiet' });
    expect(card(claude, history(claudeHistory(1))).pace).toEqual({ text: 'No pace yet: no readings of this window are kept', tone: 'quiet' });
  });
  it('turns red near the limit', () => {
    const c = card(CODEX_HOT);
    expect(c).toMatchObject({ state: 'ok', headline: '7%', tone: 'hot', plan: 'Prolite' });
    expect(c.windows[0]).toMatchObject({ name: 'Weekly', tone: 'hot' });
    expect(c.sub).toMatch(/^Weekly window · resets/);
  });
  it('says a stale figure is stale, how old it is and what brings a new one', () => {
    const c = card(GROK_STALE);
    expect(c).toMatchObject({ state: 'stale', headline: '58%' });
    expect(c.sub).toMatch(/^Billing period · resets/);
    expect(c.windows[0]).toMatchObject({ stale: true });
    expect(c.note).toEqual({ tone: 'warn', text: 'Stale: read 9h ago, past the 6 h limit, so it may be out of date.', todo: 'A new reading comes the next time Grok reports one.' });
  });
  it('says when the window started over since it was read, with no figure', () => {
    const passed = win({ kind: 'weekly', label: 'weekly window', usedPercent: 60, remainingPercent: 40, resetsAt: iso(NOW - 5 * H), resetSinceReading: true, observedAt: iso(NOW - 3 * D) });
    const c = card(agent('claude', 'Claude', { state: 'stale', observedAt: iso(NOW - 3 * D), source: 'x', weekly: passed, windows: [passed] }));
    expect(c).toMatchObject({ state: 'reset', headline: 'Unknown' });
    expect(c.windows[0]).toMatchObject({ figure: 'unknown', countdown: 'reset' });
    expect(c.left).toBeUndefined();
  });
});

describe('a card with no figure says which kind and what to do', () => {
  it('a reading switched off: how to turn it on, with Settings offered', () => {
    const c = card(GROK_OFF, undefined, signIn(status('grok', 'Grok CLI', { on: false, state: 'off' })));
    expect(c).toMatchObject({ state: 'off', headline: 'Reading off', settings: true });
    expect(c.note).toEqual({ tone: 'quiet', text: 'Live usage from Grok CLI through its own sign-in is off, so nothing is read.', todo: 'Turn it on in Settings › Usage. The first reading comes within a minute.' });
  });
  it('offers Settings once for live usage, preserving a genuinely different setup method', () => {
    const off = signIn(status('claude', 'Claude Code', { via: 'cli', on: false, state: 'off' }));
    const agentRow = agent('claude', 'Claude');
    const switchOn = { source: 'Claude usage', text: 'Open Settings › Usage › Claude.' };
    const normal = card(agentRow, history({ ...claudeHistory(0), switchOn }), off);
    expect(normal.settings).toBe(true);
    expect(normal.switchOn).toBeUndefined();
    const custom = { ...switchOn, paste: 'status line fixture' };
    expect(card(agentRow, history({ ...claudeHistory(0), switchOn: custom }), off).switchOn).toEqual(custom);
  });
  it('a reading that failed: its reason, when, and when it is asked again', () => {
    const c = card(GEMINI_FAILED);
    expect(c).toMatchObject({ state: 'failed', headline: 'Reading failed', settings: true });
    expect(c.note).toEqual({ tone: 'error', text: 'Google answered 401.' });
    expect(c.stamp).toBe('Last asked 2m ago · asked again in 3 min');
  });
  it('Claude asked through its own CLI first (2026-11-19): off says both ways; a failure says the CLI renews the sign-in and a signed-out Claude Code needs a sign-in', () => {
    const none = agent('claude', 'Claude', { source: 'the Claude CLI on this PC, then Claude Code\'s own sign-in', notes: ['x'] });
    const off = card(none, undefined, signIn(status('claude', 'Claude Code', { via: 'cli', on: false, state: 'off' })));
    expect(off).toMatchObject({ state: 'off', headline: 'Reading off', note: { text: 'Live usage from Claude Code through its own CLI and its sign-in is off, so nothing is read.' } });
    const failed = card(none, undefined, signIn(status('claude', 'Claude Code', { via: 'cli', state: 'failed', lastAttemptAt: iso(NOW - MIN), reason: 'The Claude CLI gave no usage answer within 15 seconds, so it was ended. Claude Code\'s sign-in has lapsed.' })));
    expect(failed).toMatchObject({ state: 'failed', headline: 'Reading failed' });
    expect(failed.note).toEqual({ tone: 'error', text: 'The Claude CLI gave no usage answer within 15 seconds, so it was ended. Claude Code\'s sign-in has lapsed.', todo: 'Claude Code renews a lapsed sign-in itself when its CLI is asked. If Claude Code is signed out, sign in with Claude Code itself; the next ask, within five minutes, reads it.' });
  });
  it('a reading with nothing to read, one not asked yet, one held by a pause', () => {
    expect(card(GROK_OFF, undefined, signIn(status('grok', 'Grok CLI', { state: 'skipped', reason: 'Set up for a company sign-in (Acme), so this app does not read its usage.' })))).toMatchObject({ state: 'skipped', headline: 'Not read', note: { tone: 'quiet', text: 'Set up for a company sign-in (Acme), so this app does not read its usage.' } });
    expect(card(GROK_OFF, undefined, signIn(status('grok', 'Grok CLI', { state: 'waiting' })))).toMatchObject({ state: 'waiting', headline: 'Not read yet' });
    expect(card(GROK_OFF, undefined, signIn(status('grok', 'Grok CLI', { state: 'paused' })))).toMatchObject({ state: 'paused', headline: 'Paused' });
  });
  it('a provider that reports nothing to this PC', () => {
    expect(card(AURA)).toMatchObject({ state: 'none', headline: 'No usage reported', note: { tone: 'quiet', text: 'ChatGPT reports no usage or reset times to this PC.' } });
    expect(card(AURA).mark).toBeUndefined();
  });
  it('a local model: no quota, its server’s state, model and window', () => {
    const c = card(LOCAL);
    expect(c).toMatchObject({ state: 'local', headline: 'No quota', mark: 'local', windows: [] });
    expect(c.local).toEqual({ word: 'running', tone: 'ok', detail: 'qwen3-8b · 262,144 tokens' });
    const short = card(agent('local', 'Local · Strata', { local: { kind: 'server', state: 'running', model: 'm', context: 32768, contextTokens: 262144, contextShort: true } }));
    expect(short.local?.tone).toBe('warn');
    expect(short.local?.warn).toBeTruthy();
    expect(card(agent('local', 'Local · Strata', { local: { kind: 'server', state: 'not-running', contextTokens: 262144 } })).local).toMatchObject({ word: 'not running', tone: 'quiet' });
  });
});

describe('the page', () => {
  const six = report(LOCAL, AURA, agent('cursor', 'Cursor (removed)'), GEMINI_FAILED, GROK_STALE, CODEX_HOT, CLAUDE);
  it('orders the cards, runtimes in the app’s order, and gives none to an agent with no runtime (ChatGPT) or to a local model (the owner, 2026-11-19)', () => {
    expect(usageCards(six, undefined, SIGNIN, NOW).map((c) => c.id)).toEqual(['claude', 'codex', 'antigravity', 'grok']);
    expect(usageCards(report(LOCAL, AURA), undefined, SIGNIN, NOW)).toEqual([]);
    expect(usageCards(undefined, undefined, SIGNIN, NOW)).toEqual([]);
  });
  const html = (props: Partial<Parameters<typeof UsageView>[0]>) => renderToStaticMarkup(createElement(UsageView, { now: NOW, ...props }));
  it('has its title, when it was read and Refresh, and a card for each runtime', () => {
    const page = html({ report: six, at: NOW - 20_000, signIn: SIGNIN, onRefresh: () => undefined, onSettings: () => undefined });
    expect(page).toContain('<h2>Usage</h2>');
    expect(page).toContain('Read just now');
    expect(page).toContain('Refresh');
    expect(page.match(/class="up-card /g)).toHaveLength(4);
    for (const words of ['83%', 'Max', '7%', 'Reading failed', 'Stale: read 9h ago', 'Open Settings']) expect(page).toContain(words);
    for (const words of ['No usage reported', 'No quota']) expect(page).not.toContain(words);
  });
  it('says while it reads, when it could not, and when nothing is connected', () => {
    expect(html({})).toContain('Reading…');
    expect(html({ error: 'HTTP 500' })).toContain('Couldn’t read usage: HTTP 500');
    expect(html({ report: report(CLAUDE), error: 'HTTP 500', at: NOW })).toContain('Couldn’t update just now (HTTP 500)');
    expect(html({ report: report() })).toContain('No AI tool with usage limits is connected yet.');
    expect(html({ report: report(LOCAL, AURA) })).toContain('No AI tool with usage limits is connected yet.');
    expect(html({ report: report(CLAUDE), refreshing: true, onRefresh: () => undefined })).toContain('Reading…');
  });
  it('caps the columns so rows stay level: one card alone, two and four as pairs, three and five in threes', () => {
    const capOf = (n: number) => /data-cap="(\d)"/.exec(html({ report: report(...[CLAUDE, CODEX_HOT, GROK_STALE, GEMINI_FAILED].slice(0, n)), signIn: SIGNIN }))?.[1];
    expect([1, 2, 3, 4].map(capOf)).toEqual(['1', '2', '3', '2']);
  });
  it('offers no Settings button without a way to open Settings', () => {
    expect(html({ report: report(GROK_OFF), signIn: SIGNIN })).not.toContain('Open Settings');
  });
});

// 2026-11-24: the Antigravity card's own account of what Google sent, so the owner can read it without a tool. The row
// had shown the Claude pools alone through two fixes that named a cause from other tools' descriptions.
describe('what the provider’s answer held, on the card', () => {
  const asked = iso(NOW - 4 * MIN);
  const claudeWeekly = win({ kind: 'weekly', label: 'weekly window (Claude)', usedPercent: 0, remainingPercent: 100, resetsAt: iso(NOW + 7 * D - H), observedAt: asked });
  const claude5h = win({ kind: 'five-hour', label: '5-hour window (Claude)', usedPercent: 0, remainingPercent: 100, resetsAt: iso(NOW + 5 * H - 4 * MIN), observedAt: asked });
  const NOTE = 'Google gave no reading when the app named Antigravity\'s version (it answered 403), so the app asked again without it. Asked that way, Google has sent only the Claude and GPT limits, so others may be missing here.';
  const GEMINI = agent('antigravity', 'Antigravity', { state: 'observed', source: "Antigravity's own sign-in", observedAt: asked, weekly: claudeWeekly, windows: [claudeWeekly, claude5h], notes: [NOTE, 'Plan reported by Google: Pro.'] });
  const SHAPE: UsageAnswerShape = { at: asked, fields: ['response', 'response.groups'], unread: ['bucket.description'], more: true,
    asks: [{ host: 'daily-cloudcode-pa.googleapis.com', as: 'identified', status: 403, ok: false }, { host: 'daily-cloudcode-pa.googleapis.com', as: 'plain', status: 200, ok: true }],
    groups: [
      { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', share: 'fraction', reset: true }, { id: '3p-5h', window: '5h', share: 'fraction', reset: true }] },
      { buckets: [{ share: 'amount', reset: false, disabled: true }, { id: 'odd', share: 'none', reset: true }] },
      { loose: true, buckets: [] },
    ] };
  const google = (over: Partial<StoredSignInStatus> = {}) => signIn(status('antigravity', 'Antigravity', { company: 'Google', lastReadingAt: asked, answer: SHAPE, ...over }));

  it('says each ask and how it was answered, each group and its pools, the field names, and the reader’s own notes on it', () => {
    expect(answerView(SHAPE, { tool: 'Antigravity', company: 'Google' }, GEMINI.notes, NOW)).toEqual({
      title: 'What Google’s answer held',
      about: 'Asked 4m ago. Names and yes-or-no only: no sign-in, no account and no figure is kept.',
      lines: [
        'Asked daily-cloudcode-pa.googleapis.com, naming Antigravity’s client: it answered 403, with no reading.',
        'Asked daily-cloudcode-pa.googleapis.com, without naming Antigravity’s client: it answered 200.',
        'Group “Claude and GPT models”: 3p-weekly (weekly, share given); 3p-5h (5h, share given).',
        'A group with no name: a pool whose id is not shown (no length said, an amount given, no share, no reset time, switched off for this plan); odd (no length said, no share given).',
        'Pools listed outside any group: no pools.',
        'Fields at the top of the answer: response, response.groups.',
        'Fields the reader does not use: bucket.description.',
        'More was in the answer than is listed here.',
        NOTE,
      ],
    });
    // nothing answered, and an answer with no pools
    const none = (asks: UsageAnswerShape['asks']) => answerView({ at: asked, asks, fields: [], groups: [], unread: [] }, { tool: 'Antigravity', company: 'Google' }, [], NOW).lines;
    expect(none([{ host: 'daily-cloudcode-pa.googleapis.com', as: 'plain', status: 0, ok: false }])).toEqual(['Asked daily-cloudcode-pa.googleapis.com, without naming Antigravity’s client: nothing answered, with no reading.', 'There was no answer to read.']);
    expect(none([{ host: 'daily-cloudcode-pa.googleapis.com', as: 'identified', status: 200, ok: true }])).toEqual(['Asked daily-cloudcode-pa.googleapis.com, naming Antigravity’s client: it answered 200.', 'The answer listed no pools.']);
  });

  it('is on the card whenever the reading keeps one, with a figure or without, and never for a reading that is off', () => {
    expect(card(GEMINI, undefined, google()).answer).toMatchObject({ title: 'What Google’s answer held', lines: expect.arrayContaining(['Group “Claude and GPT models”: 3p-weekly (weekly, share given); 3p-5h (5h, share given).']) });
    expect(card(GEMINI_FAILED, undefined, google({ state: 'failed', reason: 'Google answered 500.', lastAttemptAt: asked })).answer?.lines[0]).toBe('Asked daily-cloudcode-pa.googleapis.com, naming Antigravity’s client: it answered 403, with no reading.');
    expect(card(GEMINI, undefined, google({ on: false, state: 'off' })).answer).toBeUndefined();
    expect(card(GEMINI).answer).toBeUndefined();
    expect(card(CLAUDE).answer).toBeUndefined();
  });

  it('is a closed section of the card, opened by its own heading', () => {
    const page = renderToStaticMarkup(createElement(UsageView, { now: NOW, report: report(GEMINI, CLAUDE), signIn: signIn(...SIGNIN.providers.filter((p) => p.provider !== 'antigravity'), ...google().providers) }));
    expect(page.match(/<details class="up-answer">/g)).toHaveLength(1);
    expect(page).toContain('<summary>What Google’s answer held</summary>');
    expect(page).toContain('<li>Group “Claude and GPT models”: 3p-weekly (weekly, share given); 3p-5h (5h, share given).</li>');
    expect(page).not.toContain('<details class="up-answer" open');
  });
});
