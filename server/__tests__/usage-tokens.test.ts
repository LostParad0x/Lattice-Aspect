import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TOKEN_USAGE_VERSION, dayOf } from '../../shared/usage-tokens.js';
import { TokenUsage, tokenUsageFile } from '../platform/usage-tokens.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * Token activity's daily roll-up (2026-11-19, platform/usage-tokens.ts): each finished turn counted once into its day by
 * runtime in data/usage/tokens.json, kept 90 days, with usage-history.ts's conventions (version, atomic write, read-only
 * guard, a new start on another version, failures that touch nothing else), and the read-only route. Claude and Codex are
 * counted from their own session files since 2026-11-20 (usage-sessions.test.ts), so the managed turns here are another
 * runtime's, and a Claude or Codex managed turn counts nothing in this store.
 */
const DAY = 24 * 60 * 60_000;
const NOW = new Date(2026, 10, 19, 15, 0).getTime();
const grok = (input: number, output: number) => ({ kind: 'usage', text: 'Provider usage report', detail: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 100, cost_usd: 0.01 } });
const claude = (input: number, output: number) => ({ kind: 'usage', text: 'Claude turn usage', detail: { usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 100 }, reportedCostUsd: 0.01 } });

describe('the roll-up store', () => {
  it('counts nothing for a Claude or Codex managed turn: their session files hold it (never counted twice)', () => {
    const t = new TokenUsage(tmpDir(), { now: () => NOW });
    t.observe('c1', claude(10, 5));
    expect(t.finish({ actionId: 'c1', sessionId: 's', runtime: 'claude' })).toBeUndefined();
    t.observe('x1', { kind: 'usage', text: 'Provider usage report', detail: { tokenUsage: { total: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } } });
    expect(t.finish({ actionId: 'x1', sessionId: 's', runtime: 'codex' })).toBeUndefined();
    expect(t.report(7, NOW).rows).toEqual([]);
    expect(t.report(7, NOW).sources).toMatchObject({ claude: { kind: 'sessions' }, codex: { kind: 'sessions' }, grok: { kind: 'managed' }, opencode: { kind: 'managed' } });
  });

  it('takes Claude\'s and Codex\'s days, names and sources from the session files, beside the managed runtimes\' own', () => {
    const day = dayOf(NOW);
    const sessions = {
      days: () => new Map([[day, { claude: { turns: 2, counted: 5, input: 40, total: 40 } }]]),
      names: () => ({ codex: { seenAt: '2026-11-18T10:00:00.000Z', keys: ['token_usage_record.usage.input_tokens'] } }),
      source: (r: 'claude' | 'codex') => ({ kind: 'sessions' as const, since: r === 'claude' ? '2026-09-01' : undefined }),
    };
    const dir = tmpDir();
    // a count an older build kept for Claude is left out, never added to the session files' own
    fs.mkdirSync(path.join(dir, 'usage'), { recursive: true });
    fs.writeFileSync(tokenUsageFile(dir), JSON.stringify({ version: TOKEN_USAGE_VERSION, days: { [day]: { claude: { turns: 9, counted: 9, total: 999 } } }, actions: {}, names: {}, localNames: {}, counters: {} }));
    const t = new TokenUsage(dir, { now: () => NOW, sessions });
    t.observe('g1', grok(3, 1)); t.finish({ actionId: 'g1', sessionId: 's', runtime: 'grok' });
    const r = t.report(7, NOW);
    expect(r.rows).toEqual([{ day, runtimes: { claude: { turns: 2, counted: 5, input: 40, total: 40 }, grok: { turns: 1, counted: 1, input: 3, cacheRead: 100, output: 1, total: 104, reportedCostUsd: 0.01 } } }]);
    expect(r.names.codex).toEqual({ established: false, seenAt: '2026-11-18T10:00:00.000Z', keys: ['token_usage_record.usage.input_tokens'] });
    expect(r.sources).toEqual({ claude: { kind: 'sessions', since: '2026-09-01' }, codex: { kind: 'sessions' }, antigravity: { kind: 'managed', since: day }, grok: { kind: 'managed', since: day }, cursor: { kind: 'managed', since: day }, opencode: { kind: 'managed', since: day }, local: { kind: 'managed', since: day } });
  });

  it('adds a finished turn to its day once, however often its end is reported', () => {
    const dir = tmpDir();
    const t = new TokenUsage(dir, { now: () => NOW });
    t.observe('a1', grok(10, 5));
    expect(t.finish({ actionId: 'a1', sessionId: 's1', runtime: 'grok', model: 'grok-4.6' })).toMatchObject({ runtime: 'grok', model: 'grok-4.6', input: 10, output: 5, cacheRead: 100, total: 115, reportedCostUsd: 0.01 });
    expect(t.finish({ actionId: 'a1', sessionId: 's1', runtime: 'grok' })).toBeUndefined();
    t.observe('a2', grok(20, 7));
    t.finish({ actionId: 'a2', sessionId: 's1', runtime: 'grok' });
    const r = t.report(7, NOW);
    expect(r.rows).toEqual([{ day: dayOf(NOW), runtimes: { grok: { turns: 2, counted: 2, input: 30, output: 12, cacheRead: 200, total: 242, reportedCostUsd: 0.02 } } }]);
    expect(r.firstDay).toBe(dayOf(NOW));
    // kept on disk, and read back by a new store
    expect(JSON.parse(fs.readFileSync(tokenUsageFile(dir), 'utf8')).version).toBe(TOKEN_USAGE_VERSION);
    expect(new TokenUsage(dir, { now: () => NOW }).report(7, NOW).rows).toEqual(r.rows);
  });

  it('counts OpenCode ACP token reports only from its managed turn, with no account or native-session reader', () => {
    const t = new TokenUsage(tmpDir(), { now: () => NOW });
    t.observe('o1', { kind: 'usage', text: 'OpenCode ACP usage', detail: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    expect(t.finish({ actionId: 'o1', sessionId: 'private-opencode', runtime: 'opencode', model: 'lattice-local-fixture/model' })).toMatchObject({ runtime: 'opencode', model: 'lattice-local-fixture/model', input: 10, output: 5, total: 15 });
    expect(t.report(7, NOW).sources.opencode).toEqual({ kind: 'managed', since: dayOf(NOW) });
  });

  it('a turn with no usage report is a turn with no figure: counted as a turn, its tokens not reported (never 0)', () => {
    const t = new TokenUsage(tmpDir(), { now: () => NOW });
    t.finish({ actionId: 'g1', sessionId: 's', runtime: 'grok' });
    t.observe('g2', { kind: 'usage', text: 'Provider usage report', detail: {} });
    t.finish({ actionId: 'g2', sessionId: 's', runtime: 'grok' });
    expect(t.report(7, NOW).rows[0]!.runtimes.grok).toEqual({ turns: 2, counted: 0 });
  });

  it('a turn whose input never went is dropped, and its events with it', () => {
    const t = new TokenUsage(tmpDir(), { now: () => NOW });
    t.observe('x', grok(1, 1));
    expect(t.finish({ actionId: 'x', sessionId: 's', runtime: 'grok', discard: true })).toBeUndefined();
    expect(t.report(7, NOW).rows).toEqual([]);
    // and the same id can still count once its turn really runs
    t.observe('x', grok(2, 2));
    expect(t.finish({ actionId: 'x', sessionId: 's', runtime: 'grok' })?.input).toBe(2);
  });

  it('records which key names each runtime\'s real turns carried (names only), and which rest on established names', () => {
    const t = new TokenUsage(tmpDir(), { now: () => NOW });
    t.observe('c1', { kind: 'usage', text: 'Provider usage report', detail: { inputTokens: 12345, outputTokens: 678 } });
    t.finish({ actionId: 'c1', sessionId: 's', runtime: 'cursor' });
    const names = t.report(30, NOW).names;
    expect(names.cursor).toEqual({ established: false, seenAt: new Date(NOW).toISOString(), keys: ['inputTokens', 'outputTokens'] });
    expect(names.codex).toEqual({ established: false, keys: [] });
    expect(names.claude).toEqual({ established: true, keys: [] });
    expect(names.local.established).toBe(true);
    expect(JSON.stringify(names)).not.toContain('12345');
  });

  it('keeps Hermes\' counters by session, so its next turn counts only the change', () => {
    const dir = tmpDir();
    const t = new TokenUsage(dir, { now: () => NOW });
    t.observe('h1', { kind: 'usage', text: 'Hermes usage report', detail: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } });
    t.finish({ actionId: 'h1', sessionId: 'sess', runtime: 'local', localRuntime: 'hermes' });
    const again = new TokenUsage(dir, { now: () => NOW });
    again.observe('h2', { kind: 'usage', text: 'Hermes usage report', detail: { inputTokens: 160, outputTokens: 15, totalTokens: 175 } });
    expect(again.finish({ actionId: 'h2', sessionId: 'sess', runtime: 'local', localRuntime: 'hermes' })).toMatchObject({ input: 60, output: 5, total: 65 });
  });

  it('counts Local\'s turns and field names by local runtime, so Hermes\' unseen names are not hidden behind Strata\'s', () => {
    const t = new TokenUsage(tmpDir(), { now: () => NOW });
    t.observe('s1', { kind: 'usage', text: 'Local server usage report', detail: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
    t.finish({ actionId: 's1', sessionId: 'a', runtime: 'local', localRuntime: 'strata' });
    t.finish({ actionId: 'h1', sessionId: 'b', runtime: 'local', localRuntime: 'hermes' });
    let r = t.report(7, NOW);
    expect(r.rows[0]!.runtimes.local).toMatchObject({ turns: 2, local: { strata: 1, hermes: 1 } });
    expect(r.names.local.parts).toEqual({ strata: { established: true, seenAt: new Date(NOW).toISOString(), keys: ['prompt_tokens', 'completion_tokens', 'total_tokens'] }, hermes: { established: false, keys: [] } });
    t.observe('h2', { kind: 'usage', text: 'Hermes usage report', detail: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } });
    t.finish({ actionId: 'h2', sessionId: 'b', runtime: 'local', localRuntime: 'hermes' });
    r = t.report(7, NOW);
    expect(r.names.local.parts?.hermes).toMatchObject({ established: false, keys: ['inputTokens', 'outputTokens', 'totalTokens'] });
    expect(r.names.local.parts?.hermes?.seenAt).toBeDefined();
  });

  it('keeps 90 days, and the range asked for (7, 30 or 90; anything else 30)', () => {
    let now = NOW - 100 * DAY;
    const t = new TokenUsage(tmpDir(), { now: () => now });
    t.observe('old', grok(1, 1)); t.finish({ actionId: 'old', sessionId: 's', runtime: 'grok' });
    now = NOW - 20 * DAY;
    t.observe('mid', grok(1, 1)); t.finish({ actionId: 'mid', sessionId: 's', runtime: 'grok' });
    now = NOW;
    t.observe('new', grok(1, 1)); t.finish({ actionId: 'new', sessionId: 's', runtime: 'grok' });
    expect(t.report(90, NOW).rows.map((r) => r.day)).toEqual([dayOf(NOW - 20 * DAY), dayOf(NOW)]);
    expect(t.report(7, NOW).rows.map((r) => r.day)).toEqual([dayOf(NOW)]);
    expect(t.report(12, NOW).days).toBe(30);
  });

  it('starts again on another version, writes nothing while read-only, and a failed write touches nothing else', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'usage'), { recursive: true });
    fs.writeFileSync(tokenUsageFile(dir), JSON.stringify({ version: 99, days: { '2026-11-01': { claude: { turns: 5, counted: 5, total: 9 } } } }));
    expect(new TokenUsage(dir, { now: () => NOW }).report(90, NOW).rows).toEqual([]);
    const ro = tmpDir();
    const r = new TokenUsage(ro, { now: () => NOW, readOnly: () => true });
    r.observe('a', grok(1, 1)); r.finish({ actionId: 'a', sessionId: 's', runtime: 'grok' });
    expect(fs.existsSync(tokenUsageFile(ro))).toBe(false);
    // a folder where the file should be: the write fails, is logged, and the count in memory stands
    const bad = tmpDir();
    fs.mkdirSync(tokenUsageFile(bad), { recursive: true });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const b = new TokenUsage(bad, { now: () => NOW });
    b.observe('a', grok(1, 1));
    expect(() => b.finish({ actionId: 'a', sessionId: 's', runtime: 'grok' })).not.toThrow();
    expect(b.report(7, NOW).rows[0]!.runtimes.grok!.turns).toBe(1);
    log.mockRestore();
  });
});

describe('GET /api/platform/usage/tokens', () => {
  it('reads the counted days and every runtime\'s names, and changes nothing', async () => {
    const { ctx, app } = testApp();
    ctx.tokenUsage!.observe('a', grok(10, 5));
    ctx.tokenUsage!.finish({ actionId: 'a', sessionId: 's', runtime: 'grok' });
    const { status, json } = await call(app, 'GET', '/api/platform/usage/tokens?days=7');
    expect(status).toBe(200);
    expect(json).toMatchObject({ schemaVersion: TOKEN_USAGE_VERSION, days: 7, firstDay: dayOf(Date.now()) });
    expect(json.rows).toHaveLength(1);
    expect(json.rows[0].runtimes.grok).toMatchObject({ turns: 1, counted: 1, input: 10, output: 5 });
    expect(Object.keys(json.names)).toEqual(['claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local']);
    // the app's own context reads the session files for Claude and Codex (empty stand-in stores here, not read yet)
    expect(json.sources.claude).toEqual({ kind: 'sessions', reading: { files: 0, bytes: 0 } });
    expect(json.sources.grok).toEqual({ kind: 'managed', since: dayOf(Date.now()) });
  });
});
