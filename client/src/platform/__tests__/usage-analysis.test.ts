import { describe, it, expect } from 'vitest';
import { cacheRatio, type UsageFact } from '@shared/usage-analytics';
import { blankPrices, equivalent, filterRows, metrics, quotaChange, readingsForDay, series, totals, valueOf } from '../usage-analysis';
import { electricity, initial } from '../UsageResources';

const fact: UsageFact = { day: '2026-03-08', hour: 10, runtime: 'codex', turns: 1, counted: 1, projectId: 'p', agentId: 'worker', runId: 'r1', swarm: true, sessionId: 's1', model: 'example', input: 30, cacheRead: 60, cacheWrite: 10, output: 20, reasoning: 4, total: 120 };
const observations = [fact, { ...fact, projectId: 'p2', runtime: 'claude' as const, sessionId: 's2' }, { ...fact, projectId: undefined, sessionId: 's3', hour: undefined }];

describe('usage views', () => {
  it('intersects the project and every drill filter, separates unknowns and never aliases models across providers', () => {
    const byModel = { key: 'model' as const, value: valueOf(fact, 'model'), name: 'example' };
    expect(filterRows(observations, undefined, [byModel])).toHaveLength(2);
    expect(filterRows(observations, 'p2', [byModel])).toHaveLength(0);
    expect(filterRows(observations, '', [byModel])).toEqual([observations[2]]);
    expect(filterRows(observations, 'p', [{ key: 'work', name: '', value: valueOf(fact, 'work') }, byModel])).toEqual([fact]);
    expect(observations[0]?.projectId).toBe('p');
  });

  it('keeps zeros and missing observations distinct, including an unreported hour and output reasoning', () => {
    const rows = [...observations, { ...fact, hour: 11, total: 0 }];
    expect(series(rows, [9, 10, 11], 'hour')).toEqual([undefined, 240, 0]);
    expect(totals(observations).total).toBe(360);
    expect(totals([]).total).toBeUndefined();
    expect(metrics([fact])).toContainEqual(['Reported reasoning', '4']);
    expect(cacheRatio([fact, { input: 9999 }])).toBe(.6);
    expect(cacheRatio([{ input: 0, cacheRead: 0 }])).toBeUndefined();
    expect(cacheRatio([{ input: 5, cacheRead: 0 }])).toBe(0);
  });

  it('never prices unknown models, incomplete data, omitted rates or dates before the rate', () => {
    const rates = { ...blankPrices(), since: fact.day, input: '2', cacheRead: '1', cacheWrite: '4', output: '5' };
    expect(equivalent([fact], rates).cost).toBeCloseTo(.00026);
    expect(equivalent([fact], { ...rates, since: '2026-03-09' }).cost).toBeUndefined();
    expect(equivalent([fact], { ...rates, cacheWrite: '' }).cost).toBeUndefined();
    expect(equivalent([fact], { ...rates, input: '-1' }).cost).toBeUndefined();
    expect(equivalent([fact, { ...fact, model: undefined }, { ...fact, output: undefined }, { ...fact, total: 122 }, { ...fact, runtime: 'local' }], rates)).toMatchObject({ priced: 1, tokens: 120 });
    expect(electricity(initial).cost).toBeUndefined();
    expect(electricity({ ...initial, duration: '2', power: '500', electricity: '0.1' }).cost).toBe(.1);
    expect(electricity({ ...initial, energy: '0', duration: '2', power: '500', electricity: '0.1' }).cost).toBe(0);
  });

  it('uses the service time zone at midnight and compares only within observed quota windows', () => {
    const list = [78, 80, 88, 5, 6].map((usedPercent, i) => ({
      at: new Date(Date.parse('2026-03-08T04:00:00Z') + i * 3600000).toISOString(),
      resetsAt: i < 3 ? '2026-03-08T07:00:00Z' : '2026-03-15T07:00:00Z', usedPercent, source: 'test',
    }));
    const day = readingsForDay(list, '2026-03-08', 'America/New_York');
    expect(day).toHaveLength(4);
    expect(quotaChange(day)).toEqual({ resets: 1, points: 9 });
    expect(quotaChange(day.slice(1, 3))).toEqual({ resets: 1, points: undefined });
    expect(quotaChange(day.slice(0, 1)).points).toBeUndefined();
    expect(quotaChange([50, 49, 50, 52].map(usedPercent => ({ ...list[0]!, usedPercent })))).toEqual({ resets: 0, points: 2 });
    expect(quotaChange([{ ...list[0]!, usedPercent: 10 }, { ...list[3]!, usedPercent: 15 }]).points).toBeUndefined();
  });
});
