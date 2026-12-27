import { describe, expect, it } from 'vitest';
import { accountRateLimits } from '../agents/managed/codex.js';
import { claudeUsage, codexUsage, codexWindows } from '../orchestration/usage.js';
import { UsageHistory } from '../platform/usage-history.js';
import { parseClaudeUsage, parseCodexUsage } from '../platform/signin/readers.js';
import { mergeStoredSignIn } from '../platform/signin/scheduler.js';
import { exhaustedReading } from '../../shared/limits.js';
import { paidPast, creditsText } from '../../shared/usage-credits.js';
import type { ProviderUsage } from '../../shared/orchestration.js';
import { tmpDir } from './helpers.js';

// the owner, 2026-12-23. The Codex
// reading has the shape his own Codex recorded that day, with a made-up balance; the live answer's field names are those the Codex CLI reads.
const NOW = Date.parse('2026-12-23T08:20:00.000Z');
const RESET = Math.floor((NOW + 90 * 3_600_000) / 1000);
const AT = '2026-12-23T08:12:30.545Z';
const rollout = (over: Record<string, unknown> = {}) => ({ limit_id: 'codex', primary: { used_percent: 100, window_minutes: 10080, resets_at: RESET }, secondary: null, credits: { has_credits: true, unlimited: false, balance: '48210.7543050000' }, plan_type: 'prolite', rate_limit_reached_type: null, ...over });
const row = (provider: 'claude' | 'codex', r: Pick<ProviderUsage, 'windows' | 'credits'>, over: Partial<ProviderUsage> = {}): ProviderUsage => ({ provider, state: 'observed', source: 'test', observedAt: AT, scope: 'test', notes: [], ...r, ...over });

describe('Codex on credits', () => {
  it('reads the same state from all three of Codex’s answers', () => {
    const live = parseCodexUsage({ plan_type: 'prolite', rate_limit: { allowed: true, limit_reached: true, primary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: RESET } }, credits: { has_credits: true, unlimited: false, balance: '48210.7543050000', approx_local_messages: [1, 2] }, rate_limit_reached_type: null }, NOW);
    const read = accountRateLimits({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: RESET }, credits: { hasCredits: true, unlimited: false, balance: '48210.7543050000' }, planType: 'prolite', rateLimitReachedType: null } })!;
    const app = codexUsage('no-such-folder', undefined, NOW, { observedAt: AT, info: read });
    if (!live.ok) throw new Error(live.reason);
    for (const r of [codexWindows(rollout()), live, app]) {
      expect(r.credits).toEqual({ name: 'credits', balance: 48210.754305 });
      expect(paidPast(r, NOW)).toMatchObject({ kind: 'weekly', usedPercent: 100, overage: true });
      expect(creditsText(r.credits!)).toBe('48,210 credits left');
    }
  });

  it('having credits is not using them: with room left in the week the plan still pays', () => {
    const r = codexWindows(rollout({ primary: { used_percent: 99, window_minutes: 10080, resets_at: RESET } }));
    expect(r.credits).toBeDefined();
    expect(paidPast(r, NOW)).toBeUndefined();
  });

  it('goes back to the plan by itself once the week resets', () => {
    const r = codexWindows(rollout());
    expect(paidPast(r, RESET * 1000 - 1)).toBeDefined();
    expect(paidPast(r, RESET * 1000)).toBeUndefined();
  });

  it.each([
    ['no credits', { credits: { has_credits: false, unlimited: false, balance: '0' } }],
    ['a balance of zero', { credits: { has_credits: true, unlimited: false, balance: '0' } }],
    ['no credits section', { credits: null }],
    ['credits depleted', { rate_limit_reached_type: 'workspace_member_credits_depleted' }],
    ['a workspace cap', { rate_limit_reached_type: 'workspace_owner_usage_limit_reached' }],
    ['a spending control', { spend_control_reached: true }],
  ])('%s: used up is used up, and Codex is not offered work', (_, over) => {
    const r = codexWindows(rollout(over));
    expect(paidPast(r, NOW)).toBeUndefined();
    expect(exhaustedReading([row('codex', r)], 'codex', NOW)).toMatchObject({ window: 'weekly window', usedPercent: 100 });
  });

  it('on credits it can still take work over, and unlimited credits count', () => {
    expect(exhaustedReading([row('codex', codexWindows(rollout()))], 'codex', NOW)).toBeUndefined();
    const free = codexWindows(rollout({ credits: { has_credits: true, unlimited: true, balance: null }, rate_limit_reached_type: 'rate_limit_reached' }));
    expect(paidPast(free, NOW)).toBeDefined();
    expect(creditsText(free.credits!)).toBe('Unlimited credits');
  });
});

describe('Claude on extra usage', () => {
  const answer = (used: number, extra: Record<string, unknown>, fable = 10) => {
    const r = parseClaudeUsage({ five_hour: { utilization: 20, resets_at: new Date(NOW + 3_600_000).toISOString() }, seven_day: { utilization: used, resets_at: new Date(RESET * 1000).toISOString() }, seven_day_overage_included: { utilization: fable, resets_at: new Date(RESET * 1000).toISOString() }, extra_usage: extra });
    if (!r.ok) throw new Error(r.reason);
    return r;
  };
  const on = { is_enabled: true, monthly_limit: 5000, used_credits: 1240, currency: 'usd', utilization: 24.8 };

  it('says what is spent of the monthly limit, in dollars', () => {
    const r = answer(100, on);
    expect(paidPast(r, NOW)).toMatchObject({ name: 'weekly window' });
    expect(creditsText(r.credits!)).toBe('$12.40 of $50.00 extra usage spent');
    expect(creditsText(answer(100, { ...on, monthly_limit: null }).credits!)).toBe('$12.40 extra usage spent');
  });

  it('does not pay when it is off, spent, or Anthropic says it cannot', () => {
    for (const extra of [{ ...on, is_enabled: false }, { ...on, used_credits: 5000 }, { ...on, disabled_reason: 'out_of_credits' }]) expect(paidPast(answer(100, extra), NOW)).toBeUndefined();
  });

  it('one model’s limit used up is not the whole plan on extra usage', () => {
    const r = answer(40, on, 100);
    expect(r.windows.find((w) => w.name.includes('Fable'))).toMatchObject({ overage: true });
    expect(paidPast(r, NOW)).toBeUndefined();
  });

  it('a turn’s own report says it is paying; the live reading beside it says how much', () => {
    const info = { rateLimitType: 'seven_day', status: 'rejected', overageStatus: 'allowed', isUsingOverage: true, resetsAt: RESET, unifiedWindows: { seven_day: { utilization: 1, resetsAt: RESET }, five_hour: { utilization: 0.2, resetsAt: RESET } } };
    const turn = claudeUsage({ observedAt: '2026-12-23T08:15:00.000Z', info }, new Map(), NOW);
    expect(paidPast(turn, NOW)).toMatchObject({ kind: 'weekly' });
    expect(turn.credits).toEqual({ name: 'extra usage' });
    const [merged] = mergeStoredSignIn([turn], [row('claude', answer(100, on))]);
    expect(merged).toMatchObject({ observedAt: '2026-12-23T08:15:00.000Z', credits: { name: 'extra usage', spent: 12.4, limit: 50 } });
  });
});

describe('Aura’s edge cases (2026-12-23)', () => {
  const claude = row('claude', { windows: [{ name: 'weekly window', kind: 'weekly', usedPercent: 8, resetsAt: new Date(RESET * 1000).toISOString() }] });

  it('one provider on credits changes nothing about another', () => {
    const codex = row('codex', codexWindows(rollout()));
    expect(paidPast(codex, NOW)).toBeDefined();
    expect(paidPast(claude, NOW)).toBeUndefined();
    const report = new UsageHistory(tmpDir('aos-credits-'), { now: () => NOW }).report([claude, codex], { now: NOW });
    expect(report.providers.map((p) => [p.provider, !!p.paying])).toEqual([['claude', false], ['codex', true]]);
  });

  it('a reading that failed is not a limit used up, and the last figure stays', () => {
    const codex = row('codex', codexWindows(rollout({ primary: { used_percent: 60, window_minutes: 10080, resets_at: RESET } })));
    const failed: ProviderUsage = { provider: 'codex', state: 'unavailable', source: 'live', scope: 'test', windows: [], notes: ['The live reading failed.'] };
    const [kept] = mergeStoredSignIn([codex], [failed]);
    expect(kept).toMatchObject({ state: 'observed', windows: [{ usedPercent: 60 }], notes: expect.arrayContaining(['The live reading failed.']) });
    expect(paidPast(failed, NOW)).toBeUndefined();
    expect(exhaustedReading([failed], 'codex', NOW)).toBeUndefined();
  });

  it('the kept readings run on through the switch to credits and back', () => {
    const h = new UsageHistory(tmpDir('aos-credits-'), { now: () => NOW });
    const at = (hour: number, used: number, resets = RESET) => h.record([row('codex', codexWindows(rollout({ primary: { used_percent: used, window_minutes: 10080, resets_at: resets } })), { observedAt: new Date(NOW + hour * 3_600_000).toISOString() })], NOW + hour * 3_600_000);
    at(0, 97); at(2, 100); at(92, 1, RESET + 604800);
    expect(h.readings('codex', 'weekly window').map((r) => r.usedPercent)).toEqual([97, 100, 1]);
  });
});
