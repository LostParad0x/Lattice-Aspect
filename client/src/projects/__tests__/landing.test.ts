import { describe, expect, it } from 'vitest';
import type { ActivityItem, OverviewProject, SummaryRefreshRun } from '@shared/types';
import type { AttentionItem, AttentionReport } from '@shared/orchestration';
import type { ProjectActivitySummary } from '@shared/activity';
import { landingRows, pageActivity, rowWords, runWords, staleIds, waitingByProject } from '../landing';

const NOW = Date.parse('2026-11-03T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

function entry(id: string, working: number, lastMin: number | undefined, extra: Partial<OverviewProject> = {}): OverviewProject {
  return { project: { id, name: id.toUpperCase() } as OverviewProject['project'], summaryStale: false, agents: { working, idle: 0, today: 0 }, ...(lastMin !== undefined ? { lastActivityAt: ago(lastMin) } : {}), ...extra };
}
const item = (projectId: string, mark?: AttentionItem['mark']) => ({ key: `${projectId}:${Math.random()}`, projectId, ...(mark ? { mark } : {}) }) as AttentionItem;

describe('the Projects landing (2026-11-03)', () => {
  it('sorts by live sessions, then what waits on Robin, then the latest activity, not by list order', () => {
    const overview = { projects: [entry('first', 0, 5), entry('waits', 0, 600), entry('busy', 2, 900), entry('recent', 0, 1), entry('old', 0, undefined)] };
    const report = { items: [item('waits'), item('waits'), item('recent', { state: 'resolved', at: ago(1) })] } as unknown as AttentionReport;
    const rows = landingRows(overview, waitingByProject(report));
    expect(rows.map((r) => r.entry.project.id)).toEqual(['busy', 'waits', 'recent', 'first', 'old']);
    expect(rows.map(rowWords)).toEqual(['2 working', '2 need you', 'Quiet', 'Quiet', 'Quiet']);
    expect(rowWords({ working: 2, waiting: 1 })).toBe('2 working · 1 needs you');
  });

  it('leaves archived projects out, and refreshes only summaries that exist and are out of date', () => {
    const summary = { createdAt: ago(60 * 24 * 9) } as OverviewProject['summary'];
    const overview = { projects: [entry('a', 0, 1, { summary, summaryStale: true }), entry('b', 0, 1, { summaryStale: true }), entry('c', 0, 1, { summary }), entry('d', 1, 1, { summary, summaryStale: true, project: { id: 'd', name: 'D', archived: true } as OverviewProject['project'] })] };
    expect(staleIds(overview)).toEqual(['a']);
    expect(landingRows(overview, new Map()).map((r) => r.entry.project.id)).not.toContain('d');
  });

  it('words a refresh run’s progress', () => {
    const run = (r: Partial<SummaryRefreshRun>): SummaryRefreshRun => ({ startedAt: ago(1), projectIds: ['a', 'b', 'c'], done: [], failed: [], ...r });
    expect(runWords(run({ current: 'a' }))).toBe('Refreshing 1 of 3');
    expect(runWords(run({ done: ['a'], current: 'b' }))).toBe('Refreshing 2 of 3');
    expect(runWords(run({ done: ['a', 'b'], failed: [{ projectId: 'c', error: 'x' }], finishedAt: ago(0) }))).toBe('Refreshed 2, 1 failed');
    expect(runWords(run({ projectIds: [], finishedAt: ago(0) }))).toBe('Nothing was out of date');
  });
});

describe('a project page’s one activity list (2026-11-03)', () => {
  it('merges what happened and the live operations, newest first, inside seven days', () => {
    const activity = [
      { id: 'git:1', at: ago(60 * 24 * 2), kind: 'git', text: 'Commit 1' },
      { id: 'agent:x', at: ago(30), kind: 'agent', text: 'Claude Code · X', agentKey: 'claude:x' },
      { id: 'vault:n', at: ago(60 * 24 * 8), kind: 'vault', text: 'Too old' },
    ] as ActivityItem[];
    const live = { latest: [{ eventId: 'e1', sessionKey: 'claude:x', line: 'Edited a.ts', at: ago(5), status: 'succeeded' }] } as unknown as ProjectActivitySummary;
    const lines = pageActivity(activity, live, NOW);
    expect(lines.map((l) => l.id)).toEqual(['live:e1', 'agent:x', 'git:1']);
    expect(lines[0]).toMatchObject({ kind: 'live', live: { sessionKey: 'claude:x', eventId: 'e1' } });
    expect(lines[1]!.agentKey).toBe('claude:x');
    expect(pageActivity(activity, undefined, NOW).map((l) => l.id)).toEqual(['agent:x', 'git:1']);
  });
});
