import { describe, expect, it } from 'vitest';
import { ageText, summaryNeeds } from '../summary-needs';

const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();
const project = (id: string, name: string, ageDays: number, waiting: string[], stale = false, reason?: string) => ({
  project: { id, name },
  summary: { createdAt: daysAgo(ageDays), waiting: waiting.map((text) => ({ text })) },
  summaryStale: stale,
  ...(reason ? { summaryStaleReason: reason } : {}),
});

describe('Needs-you items from project summaries (2026-11-03)', () => {
  it('collapses a month-old summary into one aged row instead of its waiting items', () => {
    const out = summaryNeeds([project('he', 'Harbor Echo', 29, ['Approve the colours', 'Decide which button sends', 'A third'], true, 'Older than a week')], NOW);
    expect(out).toEqual([{ kind: 'aged', key: `s-he-${daysAgo(29).slice(0, 10)}`, projectId: 'he', projectName: 'Harbor Echo', ageDays: 29, waiting: 3 }]);
    expect(`Harbor Echo's summary is ${ageText(out[0]!.ageDays)}`).toBe("Harbor Echo's summary is 29 days old");
  });

  it('keeps a recent summary’s waiting items, each with its age, and its out-of-date row with the reason', () => {
    const out = summaryNeeds([project('ao', 'Lattice Aspect', 2, ['Review the PR'], true, 'New activity since this was written')], NOW);
    expect(out).toEqual([
      { kind: 'waiting', key: 'w-ao-0', projectId: 'ao', projectName: 'Lattice Aspect', text: 'Review the PR', ageDays: 2 },
      { kind: 'stale', key: 's-ao', projectId: 'ao', projectName: 'Lattice Aspect', ageDays: 2, reason: 'New activity since this was written' },
    ]);
  });

  it('says nothing for a project with no summary, and a summary exactly a week old is still trusted', () => {
    expect(summaryNeeds([{ project: { id: 'x', name: 'X' }, summaryStale: false }], NOW)).toEqual([]);
    expect(summaryNeeds([project('w', 'Week', 7, ['One'])], NOW).map((n) => n.kind)).toEqual(['waiting']);
    expect(ageText(0)).toBe('today');
    expect(ageText(1)).toBe('1 day old');
  });
});
