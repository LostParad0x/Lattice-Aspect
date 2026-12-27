import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BILLING_PERIOD_WINDOW, type ConnectedAgentUsage, type ConnectedUsageReport, type CrewUsageWindow } from '@shared/platform';
import type { UsageHistoryReport, UsageProviderHistory, UsageSwitchOn } from '@shared/usage-pace';
import type { StoredSignInReport, StoredSignInStatus } from '@shared/usage-signin';
import { RailUsageView } from '../RailUsage';
import { SignInUsageLinesView, statusText } from '../SignInUsage';
import { SIGNIN_WAIT_MAX_MS, SIGNIN_WAIT_POLL_MS, USAGE_POLL_MS, signInFollower, signInPollMs, signInStamp } from '../hooks';

/**
 * The navigation's Weekly usage block with the live sign-in readings switched on (the owner, 2026-11-10). His screenshot was taken in the minute after he switched all three on:
 * Claude's newest reading was 2.5 days old with its reset passed, Codex's 33 hours old, no live reading had been asked
 * yet, and the block offered the status line and the Codex account read as if nothing were on. Fixture reports shaped as
 * the installed service answered that evening (GET /api/platform/usage/connected, /history?days=0, /signin).
 */
const NOW = Date.parse('2026-11-11T01:00:20.000Z');
const H = 3_600_000;
const iso = (t: number) => new Date(t).toISOString();
const LIVE_CLAUDE = "Claude Code's own sign-in on this PC, asked live of api.anthropic.com";
const LIVE_CODEX = "Codex's own sign-in on this PC, asked live of chatgpt.com";
const GROK_FAILED = "Grok CLI's sign-in file was found but holds no sign-in this app can use.";
const CLAUDE_LAPSED = "Claude Code's sign-in has lapsed. Open Claude Code once and it renews it; this app never does.";

const weekly = (w: Partial<CrewUsageWindow>): CrewUsageWindow => ({ kind: 'weekly', label: 'weekly window', resetSinceReading: false, ...w });
const agent = (id: string, name: string, over: Partial<ConnectedAgentUsage> = {}): ConnectedAgentUsage => ({ id, name, state: 'unknown', source: 'No provider-reported source on this PC', windows: [], notes: [], ...over });
const withWeekly = (id: string, name: string, w: CrewUsageWindow, over: Partial<ConnectedAgentUsage>): ConnectedAgentUsage => agent(id, name, { weekly: w, windows: [w], ...over });

/** The four rows that report no weekly window to this PC whatever is switched on (by design). */
const SILENT: ConnectedAgentUsage[] = [
  agent('antigravity', 'Antigravity', { notes: ['Antigravity shows its quota only in the interactive /usage panel of its own CLI, with no headless or JSON form.'] }),
  agent('cursor', 'Cursor', { notes: ['Cursor reports no usage or reset times that Lattice Aspect can read without your Cursor credentials.'] }),
  agent('aura', 'ChatGPT (Aura)', { notes: ['ChatGPT reports no usage or reset times to this PC.'] }),
  agent('nova', 'Grok Bot (Nova)', { notes: ['Grok Bot reports no usage or reset times to this PC.'] }),
];

// before the switches' first asks: Claude's rate_limit_event of 2026-11-08 (58% used, reset 2026-11-10 04:00 UTC, passed)
// and Codex's rollout of 2026-11-09 (5% used, reset 2026-11-11 11:00 UTC, ahead)
const claudeOld = iso(Date.parse('2026-11-08T14:08:18.863Z'));
const codexOld = iso(Date.parse('2026-11-09T15:49:28.887Z'));
const CLAUDE_BEFORE = withWeekly('claude', 'Claude', weekly({ usedPercent: 58, resetsAt: '2026-11-10T04:00:00.000Z', resetSinceReading: true, observedAt: claudeOld, source: "Claude Code's rate_limit_event, in a turn Lattice Aspect ran" }), { state: 'stale', source: "Claude Code's rate_limit_event, in a turn Lattice Aspect ran", observedAt: claudeOld, scope: 'the Claude account' });
const CODEX_BEFORE = withWeekly('codex', 'Codex', weekly({ label: 'weekly window (primary)', usedPercent: 5, remainingPercent: 95, resetsAt: '2026-11-11T11:00:19.000Z', observedAt: codexOld }), { state: 'stale', source: 'Codex rollout telemetry (token_count → rate_limits), read-only', observedAt: codexOld, scope: 'the Codex account' });
// after them: the live readings the service took at 01:00:23 and 01:00:38
const claudeLive = iso(NOW + 3_000), codexLive = iso(NOW + 18_000);
const CLAUDE_LIVE = withWeekly('claude', 'Claude', weekly({ usedPercent: 16, remainingPercent: 84, resetsAt: '2026-11-17T03:59:58.880Z', observedAt: claudeLive, source: LIVE_CLAUDE }), { state: 'observed', source: LIVE_CLAUDE, observedAt: claudeLive, notes: ["Plan named in Claude Code's sign-in: max."] });
const CODEX_LIVE = withWeekly('codex', 'Codex', weekly({ label: 'weekly window (primary)', usedPercent: 5, remainingPercent: 95, resetsAt: '2026-11-11T11:00:19.000Z', observedAt: codexLive, source: LIVE_CODEX }), { state: 'observed', source: LIVE_CODEX, observedAt: codexLive, notes: ['Plan reported by Codex: prolite.'] });
const GROK_ROW = agent('grok-cli', 'Grok CLI', { source: "Grok CLI's own sign-in on this PC, asked live of cli-chat-proxy.grok.com", notes: [`The live reading through Grok CLI's own sign-in failed 1 minute ago: ${GROK_FAILED}`] });
// a working Grok reading: xAI's billing period is a month, so the row has no weekly window, only its billing period
const grokLive = iso(NOW + 33_000), LIVE_GROK = "Grok CLI's own sign-in on this PC, asked live of cli-chat-proxy.grok.com";
const GROK_WORKING = agent('grok-cli', 'Grok CLI', { state: 'observed', source: LIVE_GROK, observedAt: grokLive, windows: [{ kind: 'other', label: BILLING_PERIOD_WINDOW, usedPercent: 42, remainingPercent: 58, resetsAt: '2026-12-01T00:00:00.000Z', resetSinceReading: false, observedAt: grokLive, source: LIVE_GROK }], notes: ['Grok CLI reports its billing period to this PC, not a weekly window.', 'Plan reported by xAI: SuperGrok.'] });

const connected = (...agents: ConnectedAgentUsage[]): ConnectedUsageReport => ({ checkedAt: iso(NOW), staleAfterMs: 6 * H, agents });

/** A provider's history with one weekly window: its newest reading and how many it has in the window (reset: none now). */
const provider = (id: 'claude' | 'codex', state: UsageProviderHistory['state'], latest: { at: string; usedPercent: number; resetsAt: string }, readings: number | 'reset'): UsageProviderHistory => ({
  provider: id, name: id === 'claude' ? 'Claude' : 'Codex', state,
  windows: [{
    key: 'weekly window', kind: 'weekly', label: 'weekly window', latest: { ...latest, source: 'fixture' }, paceText: '',
    pace: readings === 'reset' ? { state: 'reset', readings: 1, reason: 'the window reset after the newest reading' }
      : { state: 'not-enough', readings, newestAt: latest.at, usedPercent: latest.usedPercent, resetsAt: latest.resetsAt, reason: `${readings} reading${readings === 1 ? '' : 's'} in this window, 3 needed` },
  }],
});
const history = (...providers: UsageProviderHistory[]): UsageHistoryReport => ({ schemaVersion: 1, checkedAt: iso(NOW), keepDays: 60, staleAfterMs: 6 * H, providers });
// Claude's window reset after its newest kept reading; Codex has one reading in its window
const HISTORY_BEFORE = history(provider('claude', 'stale', { at: claudeOld, usedPercent: 58, resetsAt: '2026-11-10T04:00:00.000Z' }, 'reset'), provider('codex', 'stale', { at: codexOld, usedPercent: 5, resetsAt: '2026-11-11T11:00:19.000Z' }, 1));
const HISTORY_LIVE = history(provider('claude', 'observed', { at: claudeLive, usedPercent: 16, resetsAt: '2026-11-17T03:59:58.880Z' }, 1), provider('codex', 'observed', { at: codexLive, usedPercent: 5, resetsAt: '2026-11-11T11:00:19.000Z' }, 2));

const status = (provider: StoredSignInStatus['provider'], tool: string, over: Partial<StoredSignInStatus>): StoredSignInStatus => ({ provider, tool, company: 'x', on: true, state: 'waiting', explain: 'x', ...over });
const signIn = (...providers: StoredSignInStatus[]): StoredSignInReport => ({ checkedAt: iso(NOW), providers });
const ALL_WAITING = signIn(status('claude', 'Claude Code', {}), status('codex', 'Codex', {}), status('grok', 'Grok CLI', {}));
const LIVE = signIn(
  status('claude', 'Claude Code', { state: 'ok', lastAttemptAt: claudeLive, lastReadingAt: claudeLive }),
  status('codex', 'Codex', { state: 'ok', lastAttemptAt: codexLive, lastReadingAt: codexLive }),
  status('grok', 'Grok CLI', { state: 'failed', lastAttemptAt: iso(NOW + 33_000), reason: GROK_FAILED }),
);

// the switch-on lines the service sends for a provider with no current reading and that reading off (usage-history.ts)
const CLAUDE_STATUS_LINE: UsageSwitchOn = { source: 'Claude Code status line', text: 'Switch on Claude Code’s status-line reading: add this to your Claude Code settings (~/.claude/settings.json); Claude Code then writes a reading after each update.', paste: '{"statusLine":{"type":"command","command":"node x.mjs"}}', file: '~/.claude/settings.json' };
const CODEX_ACCOUNT_READ: UsageSwitchOn = { source: 'Codex account read', text: 'Switch on Codex’s account read: set "providers": { "codexAccountUsage": true } in C:\\Data\\config.json and restart Lattice Aspect.', configKey: 'providers.codexAccountUsage', file: 'C:\\Data\\config.json' };

const rail = (p: { data: ConnectedUsageReport; history: UsageHistoryReport; signIn: StoredSignInReport; now?: number }) =>
  renderToStaticMarkup(createElement(RailUsageView, { data: p.data, history: p.history, signIn: p.signIn, now: p.now ?? NOW, canOpen: true, onOpen: () => undefined }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
/** Nothing of the two older mechanisms' instructions, and no claim that a reading is off. */
const NO_SETUP = /statusLine|status-line|settings\.json|codexAccountUsage|config\.json|Switch on|readings? (is|are) off/;

describe('his screenshot: every reading on, none asked yet', () => {
  const html = rail({ data: connected(CLAUDE_BEFORE, CODEX_BEFORE, ...SILENT), history: HISTORY_BEFORE, signIn: ALL_WAITING });
  const t = text(html);

  it('keeps the rows from before the switch, marked old, and a reading from before its reset is never a current figure', () => {
    expect(t).toContain('Claude unknown · 2d ago');
    expect(t).toContain('reset since the last reading, 2d ago');
    // 100 - 58 = 42: the figure from before Claude's reset is not offered as what is left now
    expect(t).not.toContain('42%');
    expect(t).toContain('Codex 95% left · 33h ago');
    expect(t).toContain('stale, read 33h ago');
    // each runtime that reports nothing has a line of its own saying so; no count stands for them (2026-11-12). An agent
    // with no runtime of its own (ChatGPT) has no line here at all (the owner, 2026-11-19)
    expect(t).toContain('Antigravity reports no usage Grok Bot (Nova) reports no usage');
    expect(t).not.toContain('ChatGPT (Aura)');
    expect(t).not.toMatch(/\d not reported/);
  });

  it('says the readings are on and coming, and offers no older mechanism as if nothing were on', () => {
    expect(t).toContain('Claude Code, Codex and Grok CLI: live usage is on and the first reading comes within a minute.');
    expect(t).not.toMatch(NO_SETUP);
  });
});

describe('every reading on and working', () => {
  const working = signIn(LIVE.providers[0]!, LIVE.providers[1]!, status('grok', 'Grok CLI', { state: 'ok', lastAttemptAt: grokLive, lastReadingAt: grokLive }));
  const html = rail({ data: connected(CLAUDE_LIVE, CODEX_LIVE, GROK_WORKING, ...SILENT), history: HISTORY_LIVE, signIn: working, now: NOW + 60_000 });
  const t = text(html);

  it('shows each provider\'s current figure with no setup line for it', () => {
    expect(t).toContain('Claude 84% left');
    expect(t).toContain('Codex 95% left');
    expect(t).not.toMatch(/unknown|stale|· 2d ago|· 33h ago/);
    expect(t).not.toMatch(NO_SETUP);
    expect(t).not.toContain('within a minute');
  });

  it('a working Grok shows its figure with its billing period named, never counted with those that report nothing (2026-11-10)', () => {
    expect(t).toContain('Grok CLI 58% left');
    // the period named beside its figure, the reset and age under it
    expect(t).toContain('Grok CLI 58% left · billing period resets ');
    // its meter is there, and the three runtimes that report nothing by design are the only ones listed without a figure
    // (ChatGPT, with no runtime of its own, has no line since 2026-11-19)
    expect(html.match(/fr-usage-bar/g)).toHaveLength(3);
    expect(html.match(/<li tabindex="0"/g)).toHaveLength(2);
    expect(t).not.toContain('Grok CLI reports no usage');
    expect(t).not.toContain('Grok CLI: ');
    // the block's weekly figures stay weekly: the billing period is never called weekly
    expect(t).not.toMatch(/Grok CLI[^·]*weekly/i);
  });
});

describe('a reading on and failing', () => {
  it('says why in plain words, and its own line says the reading failed, apart from the tools that report nothing', () => {
    const t = text(rail({ data: connected(CLAUDE_LIVE, CODEX_LIVE, GROK_ROW, ...SILENT), history: HISTORY_LIVE, signIn: LIVE, now: NOW + 60_000 }));
    expect(t).toContain(`Grok CLI: ${GROK_FAILED}`);
    expect(t).toContain('Grok CLI reading failed Antigravity reports no usage');
    expect(t).not.toMatch(/\d not reported/);
    expect(t).not.toMatch(NO_SETUP);
  });

  it('says why, keeps the old row marked as such, and offers no other mechanism', () => {
    const failing = signIn(status('claude', 'Claude Code', { state: 'failed', lastAttemptAt: iso(NOW - 60_000), reason: CLAUDE_LAPSED }), status('codex', 'Codex', { state: 'ok', lastReadingAt: codexLive }), status('grok', 'Grok CLI', { on: false, state: 'off' }));
    const t = text(rail({ data: connected({ ...CLAUDE_BEFORE, notes: [`The live reading through Claude Code's own sign-in failed 2 minutes ago: ${CLAUDE_LAPSED}`] }, CODEX_LIVE, ...SILENT), history: history(HISTORY_BEFORE.providers[0]!, HISTORY_LIVE.providers[1]!), signIn: failing, now: NOW + 60_000 }));
    expect(t).toContain(`Claude Code: ${CLAUDE_LAPSED} (2m ago)`);
    expect(t).toContain('Claude unknown · 2d ago');
    expect(t).not.toMatch(NO_SETUP);
    // a reading that is off says so only in System, Usage and limits
    expect(t).not.toContain('Grok CLI: live usage through its own sign-in is off');
  });
});

/**
 * the owner, 2026-11-12: Claude's row had one meter and no word for which limit it was, while Claude's own usage card showed
 * two ("Weekly · all models" at 95% used, "Weekly · Fable" at 35%). The sign-in reader dropped the Fable limit
 * (seven_day_overage_included in Anthropic's answer; "Fable limit" in Claude Code's own table of names).
 */
describe("Claude's two weekly limits", () => {
  const reset = '2026-11-17T03:59:59.000Z';
  const all = weekly({ usedPercent: 95, remainingPercent: 5, resetsAt: reset, observedAt: claudeLive, source: LIVE_CLAUDE });
  const fable = (over: Partial<CrewUsageWindow> = {}) => weekly({ label: 'weekly window (Fable)', usedPercent: 35, remainingPercent: 65, resetsAt: '2026-11-17T03:59:59.520Z', observedAt: claudeLive, source: LIVE_CLAUDE, ...over });
  const claude = (...models: CrewUsageWindow[]) => agent('claude', 'Claude', { state: 'observed', source: LIVE_CLAUDE, observedAt: claudeLive, weekly: all, windows: [all, ...models] });
  const view = (...models: CrewUsageWindow[]) => rail({ data: connected(claude(...models), CODEX_LIVE), history: HISTORY_LIVE, signIn: LIVE, now: NOW + 60_000 });

  it('names the general limit and shows the Fable limit under it with its own figure and meter', () => {
    const html = view(fable()), t = text(html);
    expect(t).toContain('Claude 5% left · all models');
    expect(t).toContain('Fable 65% left');
    // three meters: Claude's two and Codex's one
    expect(html.match(/fr-usage-bar/g)).toHaveLength(3);
    expect(html).toContain('width:65%');
    // the row is hot at 95% used; the Fable limit keeps its own tone (35% used is neither warm nor hot)
    expect(html).toContain('fr-usage-row hot');
    expect(html).toContain('class="fr-usage-model"');
    // both limits start over together, so the reset is said once, in the row's own line
    expect(t.match(/resets Mon 16 Nov/g)).toHaveLength(1);
    // the button's name says both
    expect(html).toContain('aria-label="Claude: all models, 5% left');
    expect(html).toMatch(/aria-label="Claude: all models, 5% left[^"]* · Fable 65% left\./);
  });

  it('a per-model limit near its end is toned by its own use, and says its reset when it is another time', () => {
    const html = view(fable({ usedPercent: 92, remainingPercent: 8, resetsAt: '2026-11-19T10:00:00.000Z' })), t = text(html);
    expect(html).toContain('class="fr-usage-model hot"');
    expect(t).toMatch(/Fable 8% left resets \w{3} \d+ Nov/);
  });

  it('with no per-model limit the row is as before: one figure, no name beside it', () => {
    const t = text(view());
    expect(t).toContain('Claude 5% left resets');
    expect(t).not.toContain('all models');
    // Codex's slot names are not models
    expect(t).toContain('Codex 95% left resets');
  });

  it('a per-model limit with no figure is left out, and one read before its reset says unknown, never an old figure', () => {
    expect(text(view(fable({ usedPercent: undefined, remainingPercent: undefined })))).not.toContain('Fable');
    const t = text(view(fable({ resetsAt: iso(NOW - H), resetSinceReading: true })));
    expect(t).toContain('Fable unknown');
    expect(t).not.toContain('65%');
  });
});

/**
 * the owner, 2026-11-12, of the lines that said "reports no usage": "Cursor has its own usage pools, and Anti-Grav has
 * different pools depending on the model". Every pool a runtime reports is a named figure with its own meter.
 */
describe('a runtime with several pools', () => {
  const seen = iso(NOW + 30_000), month = 30 * 24 * 60;
  const pool = (label: string, used: number, over: Partial<CrewUsageWindow> = {}): CrewUsageWindow => ({ kind: 'other', label, usedPercent: used, remainingPercent: 100 - used, resetsAt: '2026-12-01T00:00:00.000Z', resetSinceReading: false, windowMinutes: month, observedAt: seen, ...over });
  const live = (id: string, name: string, windows: CrewUsageWindow[], over: Partial<ConnectedAgentUsage> = {}) => agent(id, name, { state: 'observed', source: 'live', observedAt: seen, windows, ...over });
  const view = (...agents: ConnectedAgentUsage[]) => rail({ data: connected(...agents), history: HISTORY_LIVE, signIn: LIVE, now: NOW + 60_000 });

  it('Antigravity: one family\'s pools alone say which family, with a 5-hour pool and its own reset under it', () => {
    const weeklyClaude = weekly({ label: 'weekly window (Claude)', usedPercent: 0, remainingPercent: 100, resetsAt: '2026-11-18T00:00:00.000Z', observedAt: seen, windowMinutes: 10080 });
    const fiveClaude: CrewUsageWindow = { kind: 'five-hour', label: '5-hour window (Claude)', usedPercent: 40, remainingPercent: 60, resetsAt: iso(NOW + 3 * H), resetSinceReading: false, windowMinutes: 300, observedAt: seen };
    const t = text(view(live('antigravity', 'Antigravity', [weeklyClaude, fiveClaude], { weekly: weeklyClaude })));
    expect(t).toContain('Antigravity 100% left');
    expect(t).toContain('Claude only · resets ');
    expect(t).toMatch(/5-hour \(Claude\) 60% left resets today \d\d:\d\d/);
    // with only 5-hour pools there is no figure in the row's own place (a 5-hour figure never reads as the allowance),
    // and the pools are still shown under the runtime's name, not counted with those that report nothing
    const only = view(live('antigravity', 'Antigravity', [fiveClaude]), ...SILENT.slice(1)), to = text(only);
    expect(to).toContain('Antigravity 5-hour (Claude) 60% left');
    expect(to).not.toContain('Antigravity reports no usage');
    expect(only.match(/<li tabindex="0"/g)).toHaveLength(1);
  });
  it('Antigravity: with more than one family, every pool is listed by name with its own reset, and none stands for them all', () => {
    const pool = (label: string, left: number, hours: number, day = false): CrewUsageWindow => ({ kind: day ? 'weekly' : 'five-hour', label, usedPercent: 100 - left, remainingPercent: left, resetsAt: iso(NOW + hours * H), resetSinceReading: false, windowMinutes: day ? 10080 : 300, observedAt: seen });
    // as the service sends them: weekly ones first (server/platform/usage.ts)
    const all = [pool('weekly window (Gemini)', 38, 70, true), pool('weekly window (Claude)', 97, 90, true), pool('5-hour window (Gemini)', 81, 1), pool('5-hour window (Claude)', 60, 1)];
    const html = view(live('antigravity', 'Antigravity', all, { weekly: all[0] })), t = text(html);
    // Gemini's weekly figure is never shown as Antigravity's own
    expect(t).not.toContain('Antigravity 38% left');
    expect(t).not.toContain('only');
    expect(t).toMatch(/Antigravity Weekly \(Gemini\) 38% left resets .* 5-hour \(Gemini\) 81% left resets .* Weekly \(Claude\) 97% left resets .* 5-hour \(Claude\) 60% left resets /);
    expect(t).toMatch(/read \d+m ago/);
    // one family with no figure is not another family
    const bare = { ...all[1]! }; delete bare.usedPercent; delete bare.remainingPercent;
    expect(text(view(live('antigravity', 'Antigravity', [all[0]!, bare], { weekly: all[0] })))).toContain('Antigravity 38% left');
  });

  it("a 5-hour window is a pool beside the weekly one; a window of another meaning (extra usage) never is", () => {
    const five: CrewUsageWindow = { kind: 'five-hour', label: '5-hour window', usedPercent: 30, remainingPercent: 70, resetsAt: iso(NOW + 2 * H), resetSinceReading: false, observedAt: claudeLive };
    const extra: CrewUsageWindow = { kind: 'other', label: 'extra usage', usedPercent: 10, remainingPercent: 90, resetSinceReading: false, observedAt: claudeLive };
    const t = text(view({ ...CLAUDE_LIVE, windows: [...CLAUDE_LIVE.windows, five, extra] }));
    expect(t).toContain('Claude 84% left');
    expect(t).toContain('5-hour 70% left');
    expect(t).not.toMatch(/extra usage/i);
    // no per-model limit, so the general one is not renamed
    expect(t).not.toContain('all models');
  });
});

describe('the readings off', () => {
  it('the navigation counts the ones with no current reading and opens System for how to switch each on', () => {
    const off = signIn(status('claude', 'Claude Code', { on: false, state: 'off' }), status('codex', 'Codex', { on: false, state: 'off' }), status('grok', 'Grok CLI', { on: false, state: 'off' }));
    const [claude, codex] = HISTORY_BEFORE.providers as [UsageProviderHistory, UsageProviderHistory];
    const h = history({ ...claude, switchOn: CLAUDE_STATUS_LINE }, { ...codex, switchOn: CODEX_ACCOUNT_READ });
    const t = text(rail({ data: connected(CLAUDE_BEFORE, CODEX_BEFORE, ...SILENT), history: h, signIn: off }));
    expect(t).toContain('2 readings are off · how to switch on');
    expect(t).not.toMatch(/statusLine|codexAccountUsage|live usage is on/);
  });
});

describe('the lines in System, Usage and limits', () => {
  const lines = (r: StoredSignInReport, navigation = false) => text(renderToStaticMarkup(createElement(SignInUsageLinesView, { report: r, now: NOW, navigation })));

  it('each reading that is off, the ones waiting in one line, a pause in one line, and each failure with its reason', () => {
    const pause = 'Lattice Aspect is paused, so nothing is asked until the pause is released.';
    const t = lines(signIn(status('claude', 'Claude Code', { state: 'paused', reason: pause }), status('codex', 'Codex', { state: 'paused', reason: pause }), status('grok', 'Grok CLI', { on: false, state: 'off' })));
    expect(t).toContain('Grok CLI: live usage through its own sign-in is off. It can be turned on in Settings.');
    expect(t).toContain(`Claude Code and Codex: ${pause}`);
    expect(lines(signIn(status('codex', 'Codex', {})))).toContain('Codex: live usage is on and the first reading comes within a minute.');
    expect(lines(LIVE)).toContain(`Grok CLI: ${GROK_FAILED}`);
    // the navigation leaves out what is off and the pause
    expect(lines(signIn(status('claude', 'Claude Code', { state: 'paused', reason: pause }), status('grok', 'Grok CLI', { on: false, state: 'off' })), true).trim()).toBe('');
  });

  it('a reading with nothing to read for now is a plain note in System and never a failed ask; the navigation says it in the runtime\'s own line (2026-11-12)', () => {
    const reason = "Grok's own usage command does not report the plan's limit outside a Grok session on this setup yet.";
    const skipped = signIn(status('grok', 'Grok CLI', { state: 'skipped', lastAttemptAt: iso(NOW - 60_000), reason }));
    const html = renderToStaticMarkup(createElement(SignInUsageLinesView, { report: skipped, now: NOW }));
    expect(text(html).trim()).toBe(`Grok CLI: ${reason}`);
    expect(html).toContain('fr-usage-switch');
    expect(html).not.toContain('fr-usage-warn');
    expect(lines(skipped, true).trim()).toBe('');
    // Settings says the reason, not "Last ask failed"
    expect(statusText(skipped.providers[0]!, NOW)).toBe(reason);
  });
});

/**
 * The owner’s block, 2026-11-12
 * under a warning sign, and Grok counted among "5 not reported". Its usage is now asked of its own command, which on his
 * PC answers that it cannot show the plan's usage outside a Grok session: no fault, so one quiet line and no warning.
 */
describe("Grok's usage command with no figure to give yet", () => {
  const note = "Grok CLI: Grok's own usage command does not report the plan's limit outside a Grok session on this setup yet.";
  const row = agent('grok-cli', 'Grok CLI', { source: "Grok CLI's own usage command on this PC (grok usage --json)", notes: [note], brief: 'not available from Grok yet' });
  const skipped = signIn(LIVE.providers[0]!, LIVE.providers[1]!, status('grok', 'Grok CLI', { state: 'skipped', lastAttemptAt: iso(NOW), reason: note.replace(/^Grok CLI: /, '') }));
  const html = rail({ data: connected(CLAUDE_LIVE, CODEX_LIVE, row, ...SILENT), history: HISTORY_LIVE, signIn: skipped, now: NOW + 60_000 });
  const t = text(html);

  it('is one quiet line in the reader\'s own words, with the whole reason in its tooltip', () => {
    expect(t).toContain('Grok CLI not available from Grok yet Antigravity reports no usage');
    expect(html).toContain("does not report the plan&#x27;s limit outside a Grok session");
  });

  it('raises no warning, repeats no long note under the rows, and is not called a failure', () => {
    expect(html).not.toContain('fr-usage-warn');
    expect(t).not.toMatch(/reading failed|sign-in file|ago\)/);
    expect(t).not.toContain('Grok CLI: ');
    expect(t).not.toMatch(NO_SETUP);
  });
});

describe('reading the switches again', () => {
  it('every five seconds while a reading that is on waits for its first ask, for two minutes at most; once a minute otherwise', () => {
    expect(signInPollMs(ALL_WAITING)).toBe(SIGNIN_WAIT_POLL_MS);
    expect(signInPollMs(ALL_WAITING, SIGNIN_WAIT_MAX_MS)).toBe(USAGE_POLL_MS);
    expect(signInPollMs(LIVE)).toBe(USAGE_POLL_MS);
    expect(signInPollMs(signIn(status('claude', 'Claude Code', { on: false, state: 'off' })))).toBe(USAGE_POLL_MS);
    expect(signInPollMs(undefined)).toBe(USAGE_POLL_MS);
  });

  it('reads the usage lists again once each time a reading or a failure arrives, and never for a report with nothing new', () => {
    let clock = NOW, refreshed = 0;
    const f = signInFollower(() => refreshed++, () => clock);
    // the first report has nothing to compare with
    f.take(ALL_WAITING);
    clock += 5_000; f.take(ALL_WAITING);
    expect(refreshed).toBe(0);
    clock += 5_000; f.take(LIVE);
    expect(refreshed).toBe(1);
    clock += 60_000; f.take({ ...LIVE, checkedAt: iso(clock) });
    expect(refreshed).toBe(1);
  });

  it('while a reading waits, every five seconds for two minutes from the start of that wait; a wait found after the readers were away is a new one', () => {
    let clock = NOW;
    const f = signInFollower(() => undefined, () => clock);
    f.take(ALL_WAITING);
    expect(f.pollMs(ALL_WAITING)).toBe(SIGNIN_WAIT_POLL_MS);
    clock += 60_000; f.take(ALL_WAITING);
    expect(f.pollMs(ALL_WAITING)).toBe(SIGNIN_WAIT_POLL_MS);
    // two minutes since the wait began: once a minute, so a reading that never comes (no reader running) is not asked for every five seconds
    clock += 61_000; f.take(ALL_WAITING);
    expect(f.pollMs(ALL_WAITING)).toBe(USAGE_POLL_MS);
    // every reader left (nothing is read meanwhile) and one comes back ten minutes later to a wait: a new wait
    clock += 10 * 60_000; f.take(ALL_WAITING);
    expect(f.pollMs(ALL_WAITING)).toBe(SIGNIN_WAIT_POLL_MS);
    // the wait ends: once a minute
    clock += 5_000; f.take(LIVE);
    expect(f.pollMs(LIVE)).toBe(USAGE_POLL_MS);
  });

  it('a new reading or a failed ask changes what the usage rows are built from; asking again with nothing new does not', () => {
    expect(signInStamp(ALL_WAITING)).not.toBe(signInStamp(LIVE));
    expect(signInStamp(LIVE)).toBe(signInStamp({ ...LIVE, checkedAt: iso(NOW + 5 * 60_000) }));
    const failed = signIn(status('claude', 'Claude Code', { state: 'failed', reason: 'x' }));
    expect(signInStamp(signIn(status('claude', 'Claude Code', {})))).not.toBe(signInStamp(failed));
  });
});
