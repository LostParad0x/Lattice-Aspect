import { describe, it, expect } from 'vitest';
import { call, createApp, testConfig } from './helpers.js';
import { createContext } from '../app.js';
import { activeMark, SNOOZE_MS } from '../../shared/orchestration.js';

/**
 * Seen, Snooze and Resolve for the Needs-you list (2026-10-13): marks are kept by key in the orchestration state, read
 * back through GET /api/orchestration/attention/marks, and survive a restart of the service (a reload of the page reads
 * the same list). A snooze that has run out no longer hides anything.
 */
describe('attention marks: Seen, Snooze and Resolve persist', () => {
  it('keeps Seen, Snooze and Resolve across a restart, and Reopen removes them', async () => {
    const { config } = testConfig();
    const start = () => {
      const ctx = createContext(config, { seedReal: false, activityBackground: false });
      return { ctx, app: createApp(ctx) };
    };
    const a = start();
    for (const [key, state] of [['needs:mem:0badf00d', 'acknowledged'], ['needs:g-proj_a:12345678', 'snoozed'], ['question:claude:x:1:0', 'resolved'], ['needs:vault:aaaaaaaa', 'resolved']] as const)
      expect((await call(a.app, 'POST', '/api/orchestration/attention/mark', { key, state })).status).toBe(200);
    expect((await call(a.app, 'POST', '/api/orchestration/attention/mark', { key: 'needs:vault:aaaaaaaa', state: 'open' })).status).toBe(200);
    await a.ctx.orchestration.stop();

    const b = start();
    const res = await call(b.app, 'GET', '/api/orchestration/attention/marks');
    expect(res.status).toBe(200);
    const marks = res.json.marks;
    expect(Object.keys(marks).sort()).toEqual(['needs:g-proj_a:12345678', 'needs:mem:0badf00d', 'question:claude:x:1:0']);
    expect(marks['needs:mem:0badf00d']).toMatchObject({ state: 'acknowledged' });
    expect(marks['question:claude:x:1:0']).toMatchObject({ state: 'resolved' });
    const snooze = marks['needs:g-proj_a:12345678'];
    expect(snooze.state).toBe('snoozed');
    const left = Date.parse(snooze.until) - Date.now();
    expect(left).toBeGreaterThan(SNOOZE_MS - 60_000);
    expect(left).toBeLessThanOrEqual(SNOOZE_MS);
    await b.ctx.orchestration.stop();
  });

  it('drops a snooze whose time has passed, and refuses keys outside the rule', async () => {
    const { config } = testConfig();
    const ctx = createContext(config, { seedReal: false, activityBackground: false });
    const app = createApp(ctx);
    const past = new Date(Date.now() - 1000).toISOString();
    expect((await call(app, 'POST', '/api/orchestration/attention/mark', { key: 'needs:w-p-0:deadbeef', state: 'snoozed', until: past })).status).toBe(200);
    expect((await call(app, 'GET', '/api/orchestration/attention/marks')).json.marks).toEqual({});
    expect((await call(app, 'POST', '/api/orchestration/attention/mark', { key: 'needs/../x y', state: 'acknowledged' })).status).toBe(400);
    await ctx.orchestration.stop();
  });

  it('keeps a Needs-you row handled while its words stand, and forgets live items after two weeks (2026-11-03)', async () => {
    const { config } = testConfig();
    const ctx = createContext(config, { seedReal: false, activityBackground: false });
    const app = createApp(ctx);
    const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
    ctx.orchestration.store.mutate((s) => {
      s.attentionMarks['needs:w-proj_a-0:dc596577'] = { state: 'resolved', at: old };
      s.attentionMarks['needs:s-proj_a:7031fdd5'] = { state: 'acknowledged', at: old };
      s.attentionMarks['question:claude:x:1:0'] = { state: 'resolved', at: old };
      s.attentionMarks['needs:g-proj_a:12345678'] = { state: 'snoozed', at: old, until: old };
    });
    // the pruning runs on the next mark
    expect((await call(app, 'POST', '/api/orchestration/attention/mark', { key: 'needs:mem:0badf00d', state: 'acknowledged' })).status).toBe(200);
    expect(Object.keys(ctx.orchestration.store.state.attentionMarks).sort()).toEqual(['needs:mem:0badf00d', 'needs:s-proj_a:7031fdd5', 'needs:w-proj_a-0:dc596577']);
    await ctx.orchestration.stop();
  });

  it('keeps at most 500 Needs-you row marks, dropping the oldest', async () => {
    const { config } = testConfig();
    const ctx = createContext(config, { seedReal: false, activityBackground: false });
    const app = createApp(ctx);
    const at = (i: number) => new Date(Date.parse('2026-10-01T00:00:00.000Z') + i * 60_000).toISOString();
    ctx.orchestration.store.mutate((s) => {
      for (let i = 0; i < 505; i++) s.attentionMarks[`needs:w-p-${i}:${String(i).padStart(8, '0')}`] = { state: 'resolved', at: at(i) };
    });
    expect((await call(app, 'POST', '/api/orchestration/attention/mark', { key: 'needs:mem:0badf00d', state: 'acknowledged' })).status).toBe(200);
    const keys = Object.keys(ctx.orchestration.store.state.attentionMarks);
    expect(keys).toHaveLength(500);
    expect(keys).toContain('needs:mem:0badf00d');
    expect(keys).not.toContain('needs:w-p-5:00000005');
    expect(keys).toContain('needs:w-p-6:00000006');
    await ctx.orchestration.stop();
  });

  it('activeMark: Seen and Resolve stand, a snooze only until its time', () => {
    const now = Date.parse('2026-10-13T12:00:00.000Z');
    const at = '2026-10-13T11:00:00.000Z';
    expect(activeMark(undefined, now)).toBeUndefined();
    expect(activeMark({ state: 'acknowledged', at }, now)).toEqual({ state: 'acknowledged', at });
    expect(activeMark({ state: 'resolved', at }, now)).toEqual({ state: 'resolved', at });
    expect(activeMark({ state: 'snoozed', at, until: '2026-10-13T13:00:00.000Z' }, now)?.state).toBe('snoozed');
    expect(activeMark({ state: 'snoozed', at, until: '2026-10-13T11:59:59.000Z' }, now)).toBeUndefined();
    expect(activeMark({ state: 'snoozed', at }, now), 'a snooze without a time hides nothing').toBeUndefined();
  });
});
