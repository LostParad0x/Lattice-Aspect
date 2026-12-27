import { describe, expect, it } from 'vitest';
import { antigravityTokens, claudeTokens, codexTokens, dayOf, hasTokens, hermesTokens, keyNames, newestTokens, strataTokens, turnTokens, V3_USAGE_TEXT, type UsageEvent } from './usage-tokens';

/**
 * Token activity's normalisers (2026-11-19): one per runtime's raw usage shape, turning a turn's usage events into one
 * count. Fixtures shaped as each adapter emits them (server/agents/managed/*.ts), including the empty object and the
 * runtimes that report several times a turn. A figure not reported stays absent, never 0.
 */
const ev = (detail: Record<string, unknown>, text = 'Provider usage report'): UsageEvent => ({ text, detail });

describe('Claude', () => {
  it('reads the turn result: Anthropic names, input without the cache, and its own reported cost', () => {
    const rate = ev({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1 }, 'Claude runtime usage report');
    const turn = ev({ usage: { input_tokens: 12, cache_read_input_tokens: 4000, cache_creation_input_tokens: 300, output_tokens: 250 }, reportedCostUsd: 0.0421 }, 'Claude turn usage');
    expect(claudeTokens([rate, turn])).toEqual({ counts: { input: 12, cacheRead: 4000, cacheWrite: 300, output: 250, total: 4562, reportedCostUsd: 0.0421 }, keys: ['usage.input_tokens', 'usage.cache_read_input_tokens', 'usage.cache_creation_input_tokens', 'usage.output_tokens'] });
  });
  it('an interrupted turn (usage: {}) counts nothing, and a turn of rate-limit reports alone is no count', () => {
    const t = claudeTokens([ev({ usage: {}, reportedCostUsd: undefined }, 'Claude turn usage')]);
    expect(t?.counts).toEqual({});
    expect(hasTokens(t?.counts)).toBe(false);
    expect(claudeTokens([ev({ status: 'allowed' }, 'Claude runtime usage report')])).toBeUndefined();
  });
});

describe('Codex', () => {
  const usage = (total: Record<string, number>, last: Record<string, number>) => ev({ threadId: 't', turnId: 'u', tokenUsage: { total, last, modelContextWindow: 272000 } });
  it('several reports a turn with a thread-long total: the turn is the change since before its first call', () => {
    const events = [
      ev({ rateLimits: { primary: { usedPercent: 5 } } }),
      usage({ inputTokens: 11000, cachedInputTokens: 8000, outputTokens: 400, reasoningOutputTokens: 100, totalTokens: 11400 }, { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100, reasoningOutputTokens: 20, totalTokens: 1100 }),
      usage({ inputTokens: 13000, cachedInputTokens: 9500, outputTokens: 600, reasoningOutputTokens: 150, totalTokens: 13600 }, { inputTokens: 2000, cachedInputTokens: 1500, outputTokens: 200, reasoningOutputTokens: 50, totalTokens: 2200 }),
    ];
    // before the turn: 10000 in (7500 cached), 300 out, 10300 total; after: 13000 (9500), 600, 13600
    expect(codexTokens(events)?.counts).toEqual({ input: 1000, cacheRead: 2000, output: 300, reasoning: 70, total: 3300 });
  });
  it('a total that runs for the turn alone gives the newest total', () => {
    const one = usage({ inputTokens: 500, cachedInputTokens: 100, outputTokens: 50, totalTokens: 550 }, { inputTokens: 500, cachedInputTokens: 100, outputTokens: 50, totalTokens: 550 });
    const two = usage({ inputTokens: 900, cachedInputTokens: 300, outputTokens: 80, totalTokens: 980 }, { inputTokens: 400, cachedInputTokens: 200, outputTokens: 30, totalTokens: 430 });
    expect(codexTokens([one, two])?.counts).toEqual({ input: 600, cacheRead: 300, output: 80, total: 980 });
  });
  it('rate-limit reports alone are no count; snake-case names are read too', () => {
    expect(codexTokens([ev({ rateLimits: {} })])).toBeUndefined();
    expect(codexTokens([ev({ tokenUsage: { total: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })])?.counts).toEqual({ input: 10, output: 2, total: 12 });
  });
});

describe('Antigravity', () => {
  it('counts the turn result and never adds the steps to it', () => {
    const events = [ev({ input_tokens: 3, output_tokens: 1 }, 'Provider usage report (step)'), ev({ input_tokens: 5, output_tokens: 2 }, 'Provider usage report (step)'), ev({ input_tokens: 9, output_tokens: 4 }, 'Provider usage report (turn result)')];
    expect(antigravityTokens(events)?.counts).toEqual({ input: 9, output: 4, total: 13 });
  });
  it('without a result, the newest step alone', () => {
    expect(antigravityTokens([ev({ input_tokens: 3, output_tokens: 1 }, 'Provider usage report (step)'), ev({ input_tokens: 5, output_tokens: 2 }, 'Provider usage report (step)')])?.counts).toEqual({ input: 5, output: 2, total: 7 });
  });
  it('an empty usage object counts nothing but keeps its (empty) names', () => {
    expect(antigravityTokens([ev({}, 'Provider usage report (turn result)')])).toEqual({ counts: {}, keys: [] });
  });
});

describe('Grok and Cursor (plainly named keys)', () => {
  it('Grok: the prompt result; a context update (used, size) is not a count', () => {
    const events = [ev({ used: 40000, size: 256000 }), ev({ inputTokens: 12, outputTokens: 7, totalTokens: 19 })];
    expect(newestTokens(events)?.counts).toEqual({ input: 12, output: 7, total: 19 });
    expect(turnTokens('grok', undefined, events)?.keys).toEqual(['inputTokens', 'outputTokens', 'totalTokens']);
  });
  it('an input that holds the cache (total = input + output) has the cache taken out of it', () => {
    expect(newestTokens([ev({ inputTokens: 1200, cachedReadTokens: 1100, outputTokens: 34, totalTokens: 1234 })])?.counts).toEqual({ input: 100, cacheRead: 1100, output: 34, total: 1234 });
  });
  it('Cursor: its result usage; one without a total keeps the input as reported', () => {
    expect(turnTokens('cursor', undefined, [ev({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 40, cacheWriteTokens: 2 })])?.counts).toEqual({ input: 10, cacheRead: 40, cacheWrite: 2, output: 5, total: 57 });
    expect(turnTokens('cursor', undefined, [ev({})])?.counts).toEqual({});
  });
});

describe('Local', () => {
  it('Strata: every model call of the turn added up, the cached part taken out of OpenAI\'s prompt', () => {
    const calls = [ev({ prompt_tokens: 900, completion_tokens: 40, total_tokens: 940, prompt_tokens_details: { cached_tokens: 600 } }), ev({ prompt_tokens: 1000, completion_tokens: 60, total_tokens: 1060 }), ev({ total_tokens: 9 })];
    expect(strataTokens(calls)?.counts).toEqual({ input: 1300, cacheRead: 600, output: 100, total: 2009 });
    expect(turnTokens('local', 'strata', calls)?.keys).toContain('prompt_tokens_details.cached_tokens');
  });
  it('Hermes: session counters, so a turn is the change since the session\'s previous report', () => {
    const first = hermesTokens([ev({ inputTokens: 1200, outputTokens: 34, totalTokens: 1234, cachedReadTokens: 1100 }, 'Hermes usage report')]);
    expect(first?.counts).toEqual({ input: 100, cacheRead: 1100, output: 34, total: 1234 });
    const next = hermesTokens([ev({ inputTokens: 2000, outputTokens: 84, totalTokens: 2084, cachedReadTokens: 1700 }, 'Hermes usage report')], first!.counters);
    expect(next?.counts).toEqual({ input: 200, cacheRead: 600, output: 50, total: 850 });
    // the session started again (a counter went down): its own figure stands
    expect(hermesTokens([ev({ inputTokens: 50, outputTokens: 5, totalTokens: 55 })], first!.counters)?.counts).toEqual({ input: 50, output: 5, total: 55 });
  });
});

describe('the pieces', () => {
  it('keeps key names only, nested ones dotted, never values', () => {
    expect(keyNames({ a: 1, b: { c: 2, d: { e: 3 } }, 'bad key': 4 })).toEqual(['a', 'b.c', 'b.d.e']);
  });
  it('a turn with no usage event is no count, and the day is this machine\'s', () => {
    expect(turnTokens('claude', undefined, [])).toBeUndefined();
    expect(dayOf(new Date(2026, 10, 19, 23, 59).getTime())).toBe('2026-11-19');
  });
});

describe('a v2 (provider v3) turn', () => {
  it('is read from the driver\'s one shape on every runtime, newest report first (Local · Strata: every call added up); the v1 readers never see it', () => {
    const v3 = (detail: Record<string, unknown>): UsageEvent => ({ text: V3_USAGE_TEXT, detail });
    // the stand-in's result as the v3 Claude driver passes it on: input, cache read, cache write and output
    const result = v3({ inputTokens: 2400, outputTokens: 520, cachedTokens: 8000, cacheWriteTokens: 600, costUsd: 0.0123 });
    expect(turnTokens('claude', undefined, [v3({ inputTokens: 100, outputTokens: 5 }), result])?.counts).toMatchObject({ input: 2400, cacheRead: 8000, cacheWrite: 600, output: 520, total: 11520, reportedCostUsd: 0.0123 });
    // before 2026-12-10 the service sent it with an empty text and Claude's reader looked for detail.usage: no figure
    expect(claudeTokens([{ text: '', detail: { inputTokens: 2400, outputTokens: 520 } }])).toBeUndefined();
    for (const runtime of ['codex', 'antigravity', 'grok', 'opencode'] as const) expect(turnTokens(runtime, undefined, [result])?.counts.total).toBe(11520);
    // Local · Strata reports each model call of a turn on its own (local-driver.ts): every round trip counts, not the last
    const calls = [v3({ inputTokens: 900, outputTokens: 40 }), v3({ inputTokens: 1000, outputTokens: 60 }), v3({ inputTokens: 1100, outputTokens: 25 })];
    expect(turnTokens('local', 'strata', calls)?.counts).toMatchObject({ input: 3000, output: 125, total: 3125 });
    expect(turnTokens('codex', undefined, calls)?.counts).toMatchObject({ input: 1100, output: 25, total: 1125 });
  });
});
