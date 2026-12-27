import { describe, expect, it } from 'vitest';
import { emptyHealthCounts, worstHealth, type HealthReport, type HealthRow } from '@shared/health';
import { PAGE_BUILD_CHECK, PAGE_STAMP, pageBuildCheck, withPageRow } from '../buildStamp';

/**
 * The page's own build against the service's (Issues and Releases A2, buildStamp.ts): a stale page bundle is told apart
 * from a healthy service, the desktop shell is said as its own part, and the row joins the Health list with its counts
 * worked out again. Pure functions; nothing here has been seen in the app or a browser.
 */
const AT = '2026-11-19T12:00:00.000Z';
const hex = (c: string) => c.repeat(64);
const service = (stamp: string, buildId = hex('9')) => ({ known: true, stamp, buildId });

describe('this page against the build the service runs', () => {
  it('is the same build when the stamps agree, and out of date when both are known and differ', () => {
    expect(pageBuildCheck(hex('a'), service(hex('a')), AT)).toMatchObject({ state: 'same', row: { id: PAGE_BUILD_CHECK, state: 'ok', title: 'This page' } });
    const stale = pageBuildCheck(hex('a'), service(hex('b')), AT);
    expect(stale.state).toBe('stale');
    expect(stale.row).toMatchObject({ state: 'warning', fix: expect.stringContaining('Reload the window') });
    expect(stale.row.sentence).toContain(`stamp ${'a'.repeat(12)}`);
    expect(stale.row.sentence).toContain(`stamp ${'b'.repeat(12)}`);
  });

  it('claims nothing when either side has no stamp: the dev server, or a service with no manifest or from before identity reporting', () => {
    expect(pageBuildCheck(undefined, service(hex('a')), AT)).toMatchObject({ state: 'unknown', row: { state: 'unknown' } });
    expect(pageBuildCheck(hex('a'), { known: false, reason: 'missing' }, AT).row.sentence).toContain('reports no build of its own (missing)');
    expect(pageBuildCheck(hex('a'), undefined, AT).row.sentence).toContain('not read yet');
    // a copy built without the release tool stamps neither side: nothing to compare, nothing wrong (2026-11-26)
    const bare = pageBuildCheck(undefined, { known: false, reason: 'missing' }, AT, undefined, true);
    expect(bare).toMatchObject({ state: 'unknown', row: { state: 'ok' } });
    // an earlier install's (the owner's) unstamped page and service stay "not known" (review F4)
    expect(pageBuildCheck(undefined, { known: false, reason: 'missing' }, AT)).toMatchObject({ row: { state: 'unknown' } });
    expect(bare.row.sentence).not.toContain('release.mjs');
    expect(bare.row.fix).toBeUndefined();
    // a page built here, in a test, carries no stamp
    expect(PAGE_STAMP).toBeUndefined();
  });

  it('says the desktop shell\'s own stamp beside the page\'s, and never counts a shell of another build as wrong', () => {
    const r = pageBuildCheck(hex('a'), service(hex('a')), AT, hex('c'));
    expect(r.state).toBe('same');
    expect(r.row.sentence).toContain(`The desktop shell was built as ${'c'.repeat(12)}`);
  });

  it('joins the Health list with its counts and state worked out again, and replaces an earlier page row', () => {
    const rows: HealthRow[] = [{ id: 'vault', check: 'vault', title: 'Vault', state: 'ok', sentence: 'Fine.', ranAt: AT }];
    const counts = emptyHealthCounts();
    counts.ok = 1;
    const report: HealthReport = { checkedAt: AT, state: worstHealth(rows), counts, rows, checks: [], running: false };
    const stale = withPageRow(report, pageBuildCheck(hex('a'), service(hex('b')), AT).row)!;
    expect(stale).toMatchObject({ state: 'warning', counts: { ok: 1, warning: 1 } });
    expect(stale.rows[0]!.id).toBe(PAGE_BUILD_CHECK);
    const fixed = withPageRow(stale, pageBuildCheck(hex('b'), service(hex('b')), AT).row)!;
    expect(fixed).toMatchObject({ state: 'ok', counts: { ok: 2, warning: 0 } });
    expect(fixed.rows.filter((r) => r.id === PAGE_BUILD_CHECK)).toHaveLength(1);
    // nothing is added to a list no check has filled yet
    expect(withPageRow({ ...report, rows: [], counts: emptyHealthCounts(), state: 'unknown' }, stale.rows[0])!.rows).toEqual([]);
  });
});
