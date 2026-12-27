import { describe, expect, it } from 'vitest';
import type { BuildRecord, InstanceState, IssueProjectSummary, ReleaseRecord } from '@shared/issues';
import { buildRows, instanceRows, releaseRows } from '../release-view';
import { parseRoute, routePath } from '../TouchApp';
import { defaultProject } from '../CaptureScreen';
import { touchLinkWanted } from '../../remote/TouchLink';

/**
 * The touch view's read-only views (docs/issues/notes/E.md "Release status", "Tests"): what each instance runs is said only
 * from a fresh, observed, verified report, anything else is "unknown now" with the last report dated; a build lists what it
 * holds as recorded, with its certainty in words; the places are addresses under /touch; the link from the door's workspace
 * shows only through the door on a small screen.
 */
const NOW = Date.parse('2026-11-20T12:00:00Z');
const minutes = (m: number) => new Date(NOW - m * 60_000).toISOString();
const build = (label: string, buildId: string, membership: BuildRecord['membership'] = [], corrections: BuildRecord['corrections'] = []): BuildRecord => ({ schema: 1, id: `b_${label}`, buildId, projectId: 'aos', number: Number(label.slice(1)), label, builtAt: minutes(600), recordedAt: minutes(600), provenance: 'observed', recordedBy: { kind: 'collector', id: 'c', label: 'c', via: 'release-controller' }, source: { commit: 'abcdef1234567890', dirty: false }, components: [], artifacts: [], ancestry: [], membership, corrections, verification: [] });
const member = (issueKey: string, certainty: BuildRecord['membership'][number]['certainty']) => ({ issueId: `iss_${issueKey}`, issueKey, attemptId: 'att_1', attemptNumber: 1, basis: 'integration' as const, certainty, why: 'test' });
const builds = [build('B105', 'bid-105', [member('AOS-142', 'confirmed'), member('AOS-7', 'candidate'), member('AOS-3', 'excluded')]), build('B104', 'bid-104')];

describe('release status', () => {
  it('says what runs only from a fresh observed identity, and dates every other report as unknown now', () => {
    const inst = (over: Partial<InstanceState>): InstanceState => ({ instanceId: 'desktop-local', label: 'desktop-local', freshness: 'fresh', components: [], ...over });
    const rows = instanceRows([
      inst({ last: { buildId: 'bid-104', at: minutes(3), from: 'observation', provenance: 'observed', verified: true }, current: { buildId: 'bid-104' } }),
      inst({ instanceId: 'laptop', label: 'laptop', freshness: 'stale', last: { buildId: 'bid-104', at: minutes(120), from: 'observation', provenance: 'observed', verified: true } }),
      inst({ instanceId: 'manual', label: 'manual', last: { buildId: 'bid-105', at: minutes(2), from: 'observation', provenance: 'manual', verified: false } }),
      inst({ instanceId: 'new', label: 'new', freshness: 'none' }),
      inst({ instanceId: 'odd', label: 'odd', freshness: 'stale', last: { buildId: 'bid-999999999999999', at: minutes(90), from: 'receipt', provenance: 'observed', verified: true }, install: { attemptId: 'a', expectedBuildId: 'bid-105', stages: [{ stage: 'rolled-back', at: minutes(90), provenance: 'observed' }], outcome: 'rolled-back' } }),
    ], builds, NOW);
    expect(rows[0]).toMatchObject({ state: 'running', headline: 'Running B104' });
    expect(rows[0]!.detail).toContain('3 min ago');
    expect(rows[1]).toMatchObject({ state: 'unknown', headline: 'Unknown now' });
    expect(rows[1]!.detail).toBe('Last reported B104 at 2026-11-20 10:00 UTC (2 h ago); the report is older than 15 minutes.');
    expect(rows[2]!.detail).toContain('B105');
    expect(rows[2]!.detail).toContain('recorded manually');
    expect(rows[2]!.state).toBe('unknown');
    expect(rows[3]).toMatchObject({ state: 'none', headline: 'No report yet' });
    expect(rows[4]!.detail).toContain('an unrecorded build (bid-99999999)');
    expect(rows[4]!.install).toBe('Install of B105: rolled back (2026-11-20 10:30 UTC).');
  });

  it('a rollback or restore by hand is never said as an install of the build it put back (package G)', () => {
    const inst = (attemptId: string, stage: 'rolled-back' | 'failed' | 'install-delivered', expectedBuildId: string): InstanceState => ({ instanceId: 'desktop-local', label: 'desktop-local', freshness: 'fresh', components: [], last: { buildId: 'bid-105', at: minutes(1), from: 'observation', provenance: 'observed', verified: true }, current: { buildId: 'bid-105' }, install: { attemptId, expectedBuildId, stages: [{ stage, at: minutes(30), provenance: 'observed' }], outcome: stage === 'install-delivered' ? 'in-progress' : stage } });
    const receipt = (attemptId: string, stage: 'rolled-back' | 'failed' | 'install-delivered', expectedBuildId: string, detail: string) => ({ receiptId: `r-${attemptId}`, projectId: 'aos', attemptId, stage, instance: { id: 'desktop-local', label: 'desktop-local' }, expectedBuildId, at: minutes(30), detail, recordedAt: minutes(30), provenance: 'observed' as const, recordedBy: { kind: 'collector' as const, id: 'c', label: 'c', via: 'release-controller' as const } });
    const receipts = [receipt('rb', 'rolled-back', 'bid-104', 'rollback; snapshot 20261120-080657-pre-install'), receipt('rf', 'failed', 'bid-104', 'rollback; refused before anything changed: issues is at version 2'), receipt('rs', 'install-delivered', 'bid-105', 'restore; restore point x')];
    const rows = instanceRows([inst('rb', 'rolled-back', 'bid-104'), inst('rf', 'failed', 'bid-104'), inst('rs', 'install-delivered', 'bid-105')], builds, NOW, receipts);
    expect(rows.map((r) => r.install)).toEqual(['Rolled back by hand to B104. Not confirmed until it reports (2026-11-20 11:30 UTC).', 'Rollback to B104: refused. Nothing changed (2026-11-20 11:30 UTC).', 'Restore of B105: delivered, not confirmed (2026-11-20 11:30 UTC).']);
  });

  it('lists what each build holds as recorded, in words, leaving out exclusions, newest builds first as the service sends them', () => {
    const rows = buildRows(builds);
    expect(rows.map((r) => r.label)).toEqual(['B105', 'B104']);
    expect(rows[0]!.holds).toEqual([{ key: 'AOS-142', certainty: 'Confirmed', firm: true }, { key: 'AOS-7', certainty: 'Candidate', firm: false }]);
    expect(rows[0]!.source).toBe('abcdef1234');
    expect(rows[1]!.holds).toEqual([]);
    const corrected = buildRows([build('B106', 'bid-106', [member('AOS-7', 'candidate')], [{ id: 'c1', issueId: 'iss_AOS-7', attemptId: 'att_1', certainty: 'uncertain', basis: 'manual', note: 'reverted', by: { kind: 'owner', id: 'owner', label: 'o', via: 'page' }, at: minutes(1) }])]);
    expect(corrected[0]!.holds).toEqual([{ key: 'AOS-7', certainty: 'Uncertain', firm: false }]);
    const rel = releaseRows([{ id: 'r1', label: '1.4', channel: 'stable', buildIds: ['bid-105'], state: 'finalized' } as ReleaseRecord], builds);
    expect(rel[0]).toMatchObject({ state: 'Finalized', builds: 'B105' });
  });
});

describe('places and defaults', () => {
  it('reads its place from the address under /touch and writes it back the same way', () => {
    expect(parseRoute('/touch')).toEqual({ name: 'capture' });
    expect(parseRoute('/touch.html')).toEqual({ name: 'capture' });
    expect(parseRoute('/touch/issues')).toEqual({ name: 'issues' });
    expect(parseRoute('/touch/issues/aos/iss_1')).toEqual({ name: 'issue', projectId: 'aos', issueId: 'iss_1' });
    expect(parseRoute('/touch/issues/..%2F..%2Fx/y')).toEqual({ name: 'issues' });
    expect(parseRoute('/touch/releases/lod')).toEqual({ name: 'releases', projectId: 'lod' });
    expect(parseRoute('/touch/device')).toEqual({ name: 'device' });
    expect(parseRoute('/touch/anything-else')).toEqual({ name: 'capture' });
    for (const r of [{ name: 'issues' }, { name: 'issue', projectId: 'aos', issueId: 'iss_1' }, { name: 'releases', projectId: 'lod' }, { name: 'device' }, { name: 'capture' }] as const) expect(parseRoute(routePath(r))).toEqual(r);
  });

  it('starts a capture in the last project used, else the registered project with the most open issues', () => {
    const p = (projectId: string, open: number, over: Partial<IssueProjectSummary> = {}): IssueProjectSummary => ({ projectId, name: projectId, registered: true, archived: false, prefix: 'X', aliases: [], revision: 1, counts: { total: open, open }, ...over });
    const list = [p('aos', 3), p('lod', 9), p('old', 50, { archived: true }), p('gone', 70, { registered: false })];
    expect(defaultProject(list)).toBe('lod');
    expect(defaultProject(list, 'aos')).toBe('aos');
    expect(defaultProject(list, 'old')).toBe('lod');
    expect(defaultProject([])).toBe('');
  });

  it('offers the link from the workspace only through the door (https) on a small screen, until it is put away', () => {
    expect(touchLinkWanted({ protocol: 'https:' }, true, false)).toBe(true);
    expect(touchLinkWanted({ protocol: 'http:' }, true, false)).toBe(false);
    expect(touchLinkWanted({ protocol: 'https:' }, false, false)).toBe(false);
    expect(touchLinkWanted({ protocol: 'https:' }, true, true)).toBe(false);
  });
});
