import { describe, it, expect } from 'vitest';
import type { ActivityEvent, ActivityFeed } from '@shared/activity';
import { lineStat, nodeTone, opLabel, toneOf } from '@shared/activity';
import { layout3D, type CloudData } from '../../command/cloud';
import { agoShort, buildOverlay, followTarget, kindsOf } from '../overlay';

/** Requirement 12 (docs/LIVE-ACTIVITY.md): the overlay draws only exact, drawn nodes and never touches the map's data. */

const NOW = Date.parse('2026-10-07T12:00:00.000Z');
const iso = (agoSec: number) => new Date(NOW - agoSec * 1000).toISOString();

function event(id: string, over: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    id,
    rev: 1,
    provider: 'claude',
    sessionId: '11111111-1111-4111-8111-111111111111',
    sessionKey: 'claude:11111111-1111-4111-8111-111111111111',
    category: 'read',
    operation: 'Read',
    status: 'succeeded',
    target: { kind: 'file', path: 'C:\\repo\\src\\routes.ts', rel: 'src/routes.ts' },
    at: iso(30),
    observedAt: iso(29),
    updatedAt: iso(29),
    source: { kind: 'transcript', offset: 100, eventId: '100:0' },
    basis: 'observed',
    attribution: 'provider',
    coverage: 'complete',
    summary: 'Read routes.ts',
    ...over,
  };
}

function feed(events: ActivityEvent[], map: ActivityFeed['map']): ActivityFeed {
  return {
    enabled: true,
    checkedAt: iso(0),
    window: { minutes: 60, since: iso(3600) },
    scope: { projectId: 'p1', ns: 'act-code' },
    events,
    total: events.length,
    sessions: [],
    coverage: { collector: 'running', sources: 1, partialSources: 0, unavailableSources: 0, liveFeed: { claude: 'reported', codex: 'transcript-only' }, retentionHours: 24 },
    gaps: [],
    unattributed: [],
    notes: [],
    ...(map ? { map } : {}),
  };
}

const A = 'claude:11111111-1111-4111-8111-111111111111';
const B = 'codex:22222222-2222-4222-8222-222222222222';

describe('Live Activity overlay', () => {
  const read = event('claude:11111111-1111-4111-8111-111111111111:toolu_read', { at: iso(40) });
  const edit = event('claude:11111111-1111-4111-8111-111111111111:toolu_edit', { category: 'edit', operation: 'Edit', change: { proposed: true, applied: 'confirmed', kind: 'update', lines: { add: 12, del: 3 } }, at: iso(10), summary: 'Edited app.ts' });
  const other = event('codex:22222222-2222-4222-8222-222222222222:call_1', { provider: 'codex', sessionKey: B, sessionId: '22222222-2222-4222-8222-222222222222', at: iso(5) });
  const projection: NonNullable<ActivityFeed['map']> = {
    ns: 'act-code',
    kind: 'graphify',
    marks: [
      { nodeId: 'n1', match: 'file', tone: 'read', eventIds: [read.id], sessions: [A], at: read.at },
      { nodeId: 'n2', match: 'file', tone: 'edit-applied', eventIds: [edit.id], sessions: [A], at: edit.at },
      { nodeId: 'n9', match: 'entity', tone: 'read', eventIds: [other.id], sessions: [B], at: other.at },
    ],
    groups: [
      { community: 3, label: '03 - Projects', tone: 'read', eventIds: [read.id], sessions: [A], at: read.at, why: 'in this area' },
      { community: 8, label: '80 - Agent Intake', tone: 'read', eventIds: [other.id], sessions: [B], at: other.at, why: 'in this area' },
    ],
    unindexed: [{ eventId: 'claude:11111111-1111-4111-8111-111111111111:toolu_x', reason: 'other-worktree', detail: 'C:\\repo-wt\\x.ts' }],
  };

  it('marks only nodes the view drew, and lists the rest as not drawn with a reason', () => {
    const o = buildOverlay(feed([read, edit, other], projection), new Set(['n1', 'n2']), new Set([3]), { now: NOW });
    expect(o.marks.map((m) => m.nodeId).sort()).toEqual(['n1', 'n2']);
    expect(o.groups.map((g) => g.community)).toEqual([3]);
    const reasons = o.notDrawn.map((n) => `${n.eventId}|${n.reason}`).sort();
    expect(reasons).toEqual([`${other.id}|not-drawn`, `${other.id}|not-drawn`, 'claude:11111111-1111-4111-8111-111111111111:toolu_x|other-worktree'].sort());
    // never moved to a nearby node
    expect(o.marks.find((m) => m.nodeId === 'n9')).toBeUndefined();
  });

  it('dims other agents while one is selected and follows the selected agent only', () => {
    const o = buildOverlay(feed([read, edit, other], projection), new Set(['n1', 'n2', 'n9']), new Set([3, 8]), { now: NOW, session: B });
    expect(o.marks.find((m) => m.nodeId === 'n9')?.sel).toBe(1);
    expect(o.marks.find((m) => m.nodeId === 'n1')?.sel).toBe(-1);
    expect(followTarget(o)?.nodeId).toBe('n9');
    const none = buildOverlay(feed([read, edit, other], projection), new Set(['n1', 'n2', 'n9']), new Set([3, 8]), { now: NOW });
    expect(none.marks.every((m) => m.sel === 0)).toBe(true);
    expect(followTarget(none)).toBeUndefined();
  });

  it('pulses only what arrives while watching, and its stamp ignores the clock', () => {
    const first = buildOverlay(feed([read, edit], projection), new Set(['n1', 'n2']), new Set([3]), { now: NOW });
    expect(first.marks.some((m) => m.fresh)).toBe(false);
    const later = buildOverlay(feed([read, edit], projection), new Set(['n1', 'n2']), new Set([3]), { now: NOW + 60_000, seen: new Set([read.id]) });
    expect(later.marks.find((m) => m.nodeId === 'n2')?.fresh).toBe(true);
    expect(later.marks.find((m) => m.nodeId === 'n1')?.fresh).toBe(false);
    const again = buildOverlay(feed([read, edit], projection), new Set(['n1', 'n2']), new Set([3]), { now: NOW + 600_000 });
    expect(again.stamp).toBe(first.stamp);
  });

  it('does not change the map it is drawn on: same layout before and after, inputs untouched', () => {
    const data: CloudData = { total: 4, nodes: [['n1', 'routes.ts', 3, 2, 'code'], ['n2', 'app.ts', 3, 1, 'code'], ['n3', 'x', 5, 1, 'code'], ['n9', 'y', 8, 1, 'code']], edges: [[0, 1], [1, 2]], communities: [] };
    const before = Array.from(layout3D(data).pos);
    const f = feed([read, edit, other], projection);
    const frozen = JSON.stringify(f);
    buildOverlay(f, new Set(data.nodes.map((n) => n[0])), new Set([3, 5, 8]), { now: NOW, session: A });
    expect(JSON.stringify(f)).toBe(frozen);
    expect(Array.from(layout3D(data).pos)).toEqual(before);
  });

  it('draws nothing without a map, and nothing when the feed is off', () => {
    expect(buildOverlay(feed([read], undefined), new Set(['n1']), new Set(), { now: NOW }).marks).toEqual([]);
    expect(buildOverlay(undefined, new Set(['n1']), new Set(), { now: NOW }).stamp).toBe('');
  });

  it('says no more than the evidence: tones, labels and line counts', () => {
    expect(toneOf({ category: 'search', status: 'succeeded' })).toBe('search');
    expect(toneOf({ category: 'search', status: 'failed' })).toBe('failed');
    expect(toneOf({ category: 'edit', status: 'requested', change: { proposed: true, applied: 'pending' } })).toBe('edit-pending');
    expect(nodeTone([{ category: 'read', status: 'succeeded' }, { category: 'edit', status: 'failed', change: { proposed: true, applied: 'failed' } }])).toBe('failed');
    expect(opLabel({ category: 'edit', status: 'requested', operation: 'Edit', change: { proposed: true, applied: 'pending' } })).toBe('Edit proposed');
    expect(opLabel({ category: 'command', status: 'succeeded', operation: 'Bash', exitCode: 0 })).toBe('Command exit 0');
    expect(opLabel({ category: 'read', status: 'requested', operation: 'Read' })).toBe('Reading');
    // counts show only for a change the provider confirmed
    expect(lineStat({ category: 'edit', change: { proposed: true, applied: 'confirmed', lines: { add: 12, del: 3 } } })).toEqual({ add: 12, del: 3 });
    expect(lineStat({ category: 'edit', change: { proposed: true, applied: 'pending', lines: { add: 12, del: 3 } } })).toBeUndefined();
  });

  it('formats short times and filter kinds', () => {
    expect(agoShort(iso(5), NOW)).toBe('5s ago');
    expect(agoShort(iso(180), NOW)).toBe('3m ago');
    expect(agoShort(iso(7200), NOW)).toBe('2h ago');
    expect(kindsOf(['read', 'failure'])).toEqual(['read', 'search', 'failure']);
  });
});
