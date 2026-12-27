import { describe, expect, it, vi } from 'vitest';
import { call, NO_PAGE_KEY, testApp, waitFor } from './helpers.js';
import { PAGE_ONLY } from '../app.js';
import { HealthService, HEALTH_TICK_MS, type HealthCheck, type HealthFinding } from '../health/service.js';
import { HEALTH_LIMITS, healthSummary } from '../../shared/health.js';

/**
 * Health in one place (upgrade plan 1.7, 2026-11-10): the registry and its runner, and the two routes. Stand-in checks
 * only: nothing here looks at the PC, and the app is a disposable one on a machine of its own (hermeticMachine).
 */
const check = (id: string, run: HealthCheck['run'], extra: Partial<HealthCheck> = {}): HealthCheck => ({ id, title: `Check ${id}`, everyMs: HEALTH_TICK_MS, run, ...extra });
const fine = (sentence = 'It is as it should be.'): HealthFinding[] => [{ state: 'ok', sentence }];
/** A promise a test settles when it likes. */
function gate<T = void>() {
  let open!: (value: T) => void;
  const wait = new Promise<T>((resolve) => { open = resolve; });
  return { wait, open };
}
const settle = () => new Promise((r) => setTimeout(r, 15));

describe('the health registry', () => {
  it('lists nothing until a check has run, and reading the list runs nothing', () => {
    const h = new HealthService([check('a', () => fine()), check('b', () => fine())]);
    const r = h.report();
    expect(r).toMatchObject({ state: 'unknown', rows: [], running: false, counts: { ok: 0, warning: 0, failing: 0, unknown: 0 } });
    expect(r.checks).toEqual([{ id: 'a', title: 'Check a', everyMs: HEALTH_TICK_MS }, { id: 'b', title: 'Check b', everyMs: HEALTH_TICK_MS }]);
    for (let i = 0; i < 20; i++) h.report();
    expect(h.started).toBe(0);
    expect(healthSummary(r)).toBe('Not checked yet');
  });

  it('puts failing first, then warnings, then what is not known, then what is fine, each with its check, state, sentence and fix', async () => {
    const h = new HealthService([
      check('quiet', () => fine('Nothing to say.')),
      check('several', () => [{ part: 'one', title: 'Part one', state: 'ok', sentence: 'One is fine.', fix: 'A fix nobody needs.' }, { part: 'two', title: 'Part two', state: 'warning', sentence: 'Two is late.', fix: 'Wind it.' }]),
      check('broken', () => [{ state: 'failing', sentence: 'It is down.', fix: 'Start it.' }]),
      check('dark', () => [{ state: 'unknown', sentence: 'It could not be asked.' }]),
    ], { now: () => Date.parse('2026-11-10T12:00:00Z') });
    const r = await h.run();
    expect(r.rows.map((x) => [x.id, x.state])).toEqual([['broken', 'failing'], ['several:two', 'warning'], ['dark', 'unknown'], ['quiet', 'ok'], ['several:one', 'ok']]);
    expect(r.rows[0]).toEqual({ id: 'broken', check: 'broken', title: 'Check broken', state: 'failing', sentence: 'It is down.', fix: 'Start it.', ranAt: '2026-11-10T12:00:00.000Z' });
    expect(r.rows[1]).toMatchObject({ check: 'several', title: 'Part two', fix: 'Wind it.' });
    // a row that is fine carries no fix line, whatever its check wrote
    expect(r.rows.find((x) => x.id === 'several:one')).not.toHaveProperty('fix');
    expect(r).toMatchObject({ state: 'failing', counts: { failing: 1, warning: 1, unknown: 1, ok: 2 }, running: false });
    expect(healthSummary(r)).toBe('1 failing · 1 warning');
    expect(r.checks.every((c) => c.ranAt === '2026-11-10T12:00:00.000Z' && typeof c.ms === 'number')).toBe(true);
  });

  it('says warning when nothing fails, and all clear when nothing is wrong', async () => {
    const warn = new HealthService([check('a', () => fine()), check('b', () => [{ state: 'warning', sentence: 'Soon.' }, { part: 'x', state: 'warning', sentence: 'Sooner.' }])]);
    expect(healthSummary(await warn.run())).toBe('2 warnings');
    expect(warn.report().state).toBe('warning');
    const clear = new HealthService([check('a', () => fine()), check('b', () => fine())]);
    const r = await clear.run();
    expect(r.state).toBe('ok');
    expect(healthSummary(r)).toBe('All clear');
  });

  it('reports a check that throws, or that reports nothing, as not known, with the reason', async () => {
    const h = new HealthService([check('throws', () => { throw new Error('the folder is gone.'); }), check('rejects', async () => { throw new Error('no answer'); }), check('empty', () => [])]);
    const r = await h.run();
    expect(r.rows.map((x) => [x.id, x.state, x.sentence])).toEqual([
      ['throws', 'unknown', 'This check couldn’t run: the folder is gone.'],
      ['rejects', 'unknown', 'This check couldn’t run: no answer.'],
      ['empty', 'unknown', 'The check reported nothing.'],
    ]);
    expect(r.state).toBe('unknown');
  });

  it('ends its wait for a check past its limit, says so, and does not start that check again until the run has ended', async () => {
    const stuck = gate<HealthFinding[]>();
    let runs = 0;
    const h = new HealthService([check('slow', () => { runs++; return stuck.wait; }, { timeoutMs: 1000 }), check('other', () => fine())]);
    const began = Date.now();
    const first = await h.run();
    expect(Date.now() - began).toBeLessThan(5000);
    expect(first.rows.find((x) => x.id === 'slow')).toMatchObject({ state: 'unknown', sentence: 'This check didn’t finish within 1 s, so nothing is known.' });
    // the list carried on with the next check
    expect(first.rows.find((x) => x.id === 'other')?.state).toBe('ok');
    // asked again while the first run still hangs: it is not started a second time
    const second = await h.run('slow');
    expect(runs).toBe(1);
    expect(second.rows.find((x) => x.id === 'slow')).toMatchObject({ state: 'unknown', sentence: 'Its last run went past its 1 s limit and hasn’t ended yet, so it wasn’t started again.' });
    // once that run has ended, the check runs as usual
    stuck.open(fine());
    await settle();
    const third = await h.run('slow');
    expect(runs).toBe(2);
    expect(third.rows.find((x) => x.id === 'slow')?.state).toBe('ok');
  });

  it('cuts a row\'s words to length and redacts what looks like a credential, whatever a check wrote', async () => {
    const secret = 'sk-proj-' + 'Q'.repeat(40);
    const h = new HealthService([check('wordy', () => [{ title: 'T'.repeat(300), state: 'warning', sentence: `api_key=${secret} ${'word '.repeat(100)}`, fix: `Use token=${secret} then ${'more '.repeat(100)}` }])]);
    const row = (await h.run()).rows[0]!;
    expect(row.title.length).toBeLessThanOrEqual(HEALTH_LIMITS.title);
    expect(row.sentence.length).toBeLessThanOrEqual(HEALTH_LIMITS.sentence);
    expect(row.fix!.length).toBeLessThanOrEqual(HEALTH_LIMITS.fix);
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row.sentence).toContain('[redacted]');
  });

  it('refuses two checks with one id, and an id nobody has', async () => {
    expect(() => new HealthService([check('a', () => fine()), check('a', () => fine())])).toThrow('share an id');
    await expect(new HealthService([check('a', () => fine())]).run('b')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('one check at a time', () => {
  it('runs the checks one after another, whoever asked, and never queues one twice', async () => {
    let atOnce = 0, most = 0;
    const order: string[] = [];
    const slow = (id: string) => check(id, async () => { atOnce++; most = Math.max(most, atOnce); order.push(id); await settle(); atOnce--; return fine(); });
    const h = new HealthService([slow('a'), slow('b'), slow('c')]);
    // The owner asks for everything twice, for one check again, and the timer ticks, all at the same moment
    await Promise.all([h.run(), h.run(), h.run('b'), h.tick()]);
    expect(most).toBe(1);
    expect(h.mostAtOnce).toBe(1);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(h.started).toBe(3);
  });

  it('a tick that finds the last one still at work starts nothing', async () => {
    const hold = gate();
    let runs = 0;
    const h = new HealthService([check('a', async () => { runs++; await hold.wait; return fine(); })]);
    const first = h.tick();
    await settle();
    expect(h.report()).toMatchObject({ running: true, checks: [{ id: 'a', running: true }] });
    // the timer fires again and again while the check is still at work
    await Promise.all([h.tick(), h.tick(), h.tick()]);
    expect(runs).toBe(1);
    hold.open();
    await first;
    expect(runs).toBe(1);
    expect(h.report().running).toBe(false);
    expect(h.mostAtOnce).toBe(1);
  });

  it('runs a check only when it is due: at the first look, then not again before its own interval', async () => {
    let now = Date.parse('2026-11-10T12:00:00Z'), often = 0, seldom = 0;
    const h = new HealthService([check('often', () => { often++; return fine(); }), check('seldom', () => { seldom++; return fine(); }, { everyMs: 30 * 60_000 })], { now: () => now });
    await h.tick();
    expect([often, seldom]).toEqual([1, 1]);
    await h.tick(); // the same moment: nothing is due
    expect([often, seldom]).toEqual([1, 1]);
    for (let i = 0; i < 5; i++) { now += HEALTH_TICK_MS; await h.tick(); }
    expect([often, seldom]).toEqual([6, 1]);
    now += HEALTH_TICK_MS; await h.tick(); // 30 minutes after the first look
    expect([often, seldom]).toEqual([7, 2]);
  });

  it('the timer itself never overlaps runs, and stops', async () => {
    let atOnce = 0, most = 0, runs = 0;
    const h = new HealthService([check('slow', async () => { runs++; atOnce++; most = Math.max(most, atOnce); await new Promise((r) => setTimeout(r, 60)); atOnce--; return fine(); }, { everyMs: 0 })]);
    // a timer far quicker than the check takes: every 5 ms against 60 ms, so it fires a dozen times during each run
    h.start(5, 0);
    await waitFor(() => (runs >= 3 ? true : undefined), 15_000);
    h.stop();
    const seen = runs;
    expect(most).toBe(1);
    expect(h.mostAtOnce).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(runs).toBe(seen); // stopped: nothing more starts
    expect(most).toBe(1);
  });

  it('the timer is minutes apart, not seconds', () => {
    expect(HEALTH_TICK_MS).toBeGreaterThanOrEqual(5 * 60_000);
  });
});

describe('the routes', () => {
  it('GET /api/system/health lists every check and what it last found to the page, and runs nothing', async () => {
    const t = testApp();
    // a read like every other: the page key since 2026-11-10 (security review H2)
    expect((await call(t.app, 'GET', '/api/system/health', undefined, NO_PAGE_KEY)).status).toBe(403);
    for (const headers of [{}]) {
      const r = await call(t.app, 'GET', '/api/system/health', undefined, headers);
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ state: 'unknown', rows: [], running: false, counts: { ok: 0, warning: 0, failing: 0, unknown: 0 } });
      expect(typeof r.json.checkedAt).toBe('string');
      // build: the build this process loaded at its start (Issues and Releases A2), a core check the service always lists
      expect(r.json.checks.map((c: { id: string }) => c.id)).toEqual(['gateway', 'gateway-reads', 'gateway-keys', 'runtimes', 'starter', 'usage', 'news', 'vault', 'data-folder', 'disk', 'pause', 'leases', 'update-marker', 'remote-door', 'claude-app-index', 'home-git', 'modules', 'build', 'folder-access']);
      for (const c of r.json.checks) { expect(c.everyMs).toBeGreaterThanOrEqual(5 * 60_000); expect(typeof c.title).toBe('string'); expect(c).not.toHaveProperty('ranAt'); }
    }
    expect(t.ctx.health.started).toBe(0);
  });

  it('"run again" needs the page key: a program that only claims to be the page runs nothing', async () => {
    const t = testApp();
    const claimed = { ...NO_PAGE_KEY, origin: 'http://127.0.0.1:4871', referer: 'http://127.0.0.1:4871/', 'sec-fetch-site': 'same-origin' };
    for (const headers of [NO_PAGE_KEY, claimed, { cookie: `aos-page-${t.config.port}=made-up` }]) {
      for (const body of [{}, { check: 'data-folder' }]) {
        const r = await call(t.app, 'POST', '/api/system/health/run', body, headers);
        expect(r.status).toBe(403);
        expect(r.json.error).toBe(PAGE_ONLY);
      }
    }
    expect(t.ctx.health.started).toBe(0);
    expect(t.ctx.health.report().rows).toEqual([]);
  });

  it('with the page key it runs one check, and the list then says when', async () => {
    const t = testApp();
    const r = await call(t.app, 'POST', '/api/system/health/run', { check: 'data-folder' });
    expect(r.status).toBe(200);
    expect(r.json.rows).toHaveLength(1);
    expect(r.json.rows[0]).toMatchObject({ id: 'data-folder', check: 'data-folder', title: 'Data folder', state: 'ok', sentence: 'Lattice Aspect can save to its data folder.' });
    expect(Date.parse(r.json.rows[0].ranAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(r.json.checks.find((c: { id: string }) => c.id === 'data-folder')).toMatchObject({ ranAt: r.json.rows[0].ranAt });
    expect(t.ctx.health.started).toBe(1);
    // and the read shows the same, without running it again
    expect((await call(t.app, 'GET', '/api/system/health')).json.rows).toEqual(r.json.rows);
    expect(t.ctx.health.started).toBe(1);
  });

  it('refuses a check nobody has and a body it does not know', async () => {
    const t = testApp();
    expect((await call(t.app, 'POST', '/api/system/health/run', { check: 'no-such-check' })).status).toBe(404);
    expect((await call(t.app, 'POST', '/api/system/health/run', { check: '../etc' })).status).toBe(400);
    expect((await call(t.app, 'POST', '/api/system/health/run', { check: 'vault', also: 1 })).status).toBe(400);
    expect(t.ctx.health.started).toBe(0);
  });

  it('runs them all on a machine of its own: every check answers, none looks at the real PC, and nothing fails', async () => {
    const t = testApp();
    // Simulate default auto-discovered 'claude' absent on this PC (an explicit non-'claude' claudeBinary fails closed under J10-20).
    t.ctx.config.providers.claudeBinary = 'claude';
    vi.spyOn(t.ctx.providers, 'resolve').mockReturnValue(undefined);
    const r = await call(t.app, 'POST', '/api/system/health/run', {});
    expect(r.status).toBe(200);
    const by = new Map<string, { state: string; sentence: string }[]>();
    for (const row of r.json.rows) by.set(row.check, [...(by.get(row.check) ?? []), row]);
    expect([...by.keys()].sort()).toEqual(['build', 'claude-app-index', 'data-folder', 'disk', 'folder-access', 'gateway', 'gateway-keys', 'gateway-reads', 'home-git', 'leases', 'modules', 'news', 'pause', 'remote-door', 'runtimes', 'starter', 'update-marker', 'usage', 'vault']);
    const one = (id: string) => by.get(id)![0]!;
    // a service run from source (as every test's is) has no build of its own, which is said and is not a fault (A2)
    expect(one('build')).toMatchObject({ state: 'ok', sentence: expect.stringContaining('running from its source folder, not from a build') });
    expect(one('gateway')).toMatchObject({ state: 'ok', sentence: 'No MCP gateway is set up on this PC, so there is nothing to reach.' });
    // the machine of its own has no gateway-backend.json either (hermeticMachine): nothing of the real gateway's is read
    expect(one('gateway-reads')).toMatchObject({ state: 'ok', sentence: 'No MCP gateway is set up on this PC.' });
    expect(one('gateway-keys')).toMatchObject({ state: 'ok', sentence: 'No MCP gateway is set up on this PC, so there are no keys to expire.' });
    // no runtime's program is there (the test config names none that exists); the one Local server it names is all there is
    expect(by.get('runtimes')).toHaveLength(1);
    expect(one('runtimes')).toMatchObject({ id: 'runtimes:local-strata', state: 'ok', sentence: 'A model server over HTTP (1 configured); start one from New agent › Local.' });
    expect(one('usage')).toMatchObject({ state: 'ok', sentence: 'No AI tool that reports its usage is installed here.' });
    expect(one('news')).toMatchObject({ state: 'ok', sentence: 'AI news is off, so no source is read.' });
    expect(one('vault')).toMatchObject({ state: 'ok', sentence: 'No notes folder is set up.' });
    expect(one('pause').state).toBe('ok');
    expect(one('update-marker').state).toBe('ok');
    expect(one('remote-door')).toMatchObject({ state: 'ok', sentence: 'Remote access is off.' });
    expect(one('home-git').state).toBe('ok');
    expect(one('claude-app-index').state).toBe('ok');
    expect(one('starter')).toMatchObject({ state: 'ok', sentence: 'No agent start is waiting on Lattice Aspect’s starter.' });
    // the lease module is the repository's own, asked about this test file's own lease folder (temp-sandbox.ts)
    expect(one('leases')).toMatchObject({ state: 'ok', sentence: 'No heavy job is running, and none was left behind.' });
    expect(['ok', 'warning', 'failing']).toContain(one('disk').state); // the drive this test runs on, whatever room it has
    expect(r.json.rows.filter((x: { check: string; state: string }) => x.check !== 'disk' && x.state !== 'ok')).toEqual([]);
    expect(t.ctx.health.mostAtOnce).toBe(1);
  }, 60_000);

  it('says a pause at once, not at its next look', async () => {
    const t = testApp({ ownerName: 'Robin' });
    await t.ctx.pause.setLevel('hold', 'Robin (in Lattice Aspect on this PC)');
    await settle();
    const row = t.ctx.health.report().rows.find((x) => x.id === 'pause');
    expect(row).toMatchObject({ state: 'warning', fix: 'When work should carry on, end the pause from the pause control in the top bar or the tray menu.' });
    expect(row!.sentence).toMatch(/^Lattice Aspect is paused \(holding new work\), set \d+ s ago by Robin \(in Lattice Aspect on this PC\)\. Nothing new starts\.$/);
    await t.ctx.pause.setLevel('off', 'Robin (in Lattice Aspect on this PC)');
    await settle();
    expect(t.ctx.health.report().rows.find((x) => x.id === 'pause')).toMatchObject({ state: 'ok' });
  });
});
