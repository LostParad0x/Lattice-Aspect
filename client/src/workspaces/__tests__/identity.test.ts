import { describe, expect, it } from 'vitest';
import { crewFromSessions, crewFromTeam, gapGraph, heatOf, shownSessions } from '../identity';

describe('the motifs’ reading of the crew (2026-10-28)', () => {
  it('reads managed agents as the navigation lists them: same filter, order and slots', () => {
    const sessions = [
      { id: 'a', provider: 'claude', execution: 'running', binding: { nativeId: 'n-a' } },
      { id: 'b', provider: 'codex', execution: 'awaiting-approval' },
      { id: 'c', provider: 'codex', execution: 'idle', archivedAt: '2026-10-01' },
      { id: 'd', provider: 'antigravity', execution: 'failed', projectId: 'p1' },
      { id: 'e', provider: 'claude', execution: 'idle', projectId: 'p2' },
    ];
    // archived ones never; the rest in order, each in the slot the roster gives it
    const crew = crewFromSessions(sessions);
    expect(crew.members.map((m) => [m.keys[0], m.slot, m.tone])).toEqual([
      ['claude:a', 0, 'busy'],
      ['codex:b', 1, 'waits'],
      ['antigravity:d', 2, 'bad'],
      ['claude:e', 3, 'ok'],
    ]);
    expect(crew.members[0]!.keys).toContain('claude:n-a');
    expect([crew.busy, crew.waits]).toEqual([1, 1]);
    // a workspace with a project: only that project's agents
    expect(crewFromSessions(sessions, 'p1').members.map((m) => [m.keys[0], m.slot])).toEqual([['antigravity:d', 0]]);
  });

  it('shows the agents most recently active first, at most twelve, each keeping its colour (2026-10-30)', () => {
    // the list arrives oldest first: a long history must not show only its oldest agents
    const old = Array.from({ length: 20 }, (_, i) => ({ id: `old${i}`, execution: 'finished', updatedAt: `2026-10-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
    const shown = shownSessions(old);
    expect(shown).toHaveLength(12);
    expect(shown[0]).toEqual({ session: old[19], slot: 19 });
    expect(shown[11]!.session.id).toBe('old8');
    // an agent in a turn comes first however old its record, with the slot it always had
    const working = old.map((s, i) => (i === 2 ? { ...s, execution: 'running' } : s));
    expect(shownSessions(working)[0]).toEqual({ session: working[2], slot: 2 });
    expect(shownSessions(working).find((x) => x.session.id === 'old19')!.slot).toBe(19);
    // the same order and slots reach the panels' glow, so an active agent past the first twelve still lights up
    expect(crewFromSessions(working.map((s) => ({ ...s, provider: 'claude' }))).members[0]).toMatchObject({ keys: ['claude:old2'], slot: 2, tone: 'busy' });
    // a tie keeps the list's order; archived ones and other projects are left out before slots are given
    const few = [{ id: 'a', execution: 'x', archivedAt: 't' }, { id: 'b', execution: 'x', projectId: 'p' }, { id: 'c', execution: 'x', projectId: 'q' }, { id: 'd', execution: 'x', projectId: 'p' }];
    expect(shownSessions(few, 'p').map((x) => [x.session.id, x.slot])).toEqual([['b', 0], ['d', 1]]);
  });

  it('reads a team by its members’ states and their own identity slots', () => {
    const crew = crewFromTeam([
      { provider: 'claude', sessionId: 's1', state: 'working', color: 4 },
      { provider: 'codex', sessionId: 's2', state: 'waiting-approval', color: 1 },
      { provider: 'codex', sessionId: 's3', state: 'removed', color: 2 },
      { provider: 'claude', sessionId: 's4', state: 'idle', color: 3 },
    ]);
    expect(crew.members.map((m) => [m.keys[0], m.slot, m.tone])).toEqual([
      ['claude:s1', 4, 'busy'],
      ['codex:s2', 1, 'waits'],
      ['claude:s4', 3, 'ok'],
    ]);
  });

  it('heats the panel that holds a working agent, and in a team workspace the team’s own panels', () => {
    const crew = crewFromSessions([
      { id: 'a', provider: 'claude', execution: 'running' },
      { id: 'b', provider: 'codex', execution: 'idle' },
    ]);
    const panels = {
      p1: { type: 'conversation', params: { sessionKey: 'claude:a' } },
      p2: { type: 'conversation', params: { sessionKey: 'codex:b' } },
      p3: { type: 'editor', params: {} },
      p4: { type: 'shared-conversation', params: { roomId: 'r' } },
    };
    expect([...heatOf(panels, crew, false).keys()]).toEqual(['p1']);
    expect([...heatOf(panels, crew, true).keys()]).toEqual(['p1', 'p4']);
    expect(heatOf(panels, crewFromSessions([{ id: 'a', provider: 'claude', execution: 'idle' }]), true).size).toBe(0);
  });

  it('runs the network down the middle of the gaps, each shared side once, joined at T-junctions', () => {
    const pair = gapGraph([{ x: 0, y: 0, w: 100, h: 100 }, { x: 110, y: 0, w: 100, h: 100 }], 5);
    expect(pair.nodes).toHaveLength(6);
    expect(pair.edges).toHaveLength(7);
    expect(pair.nodes.filter((n) => n.degree === 3).map((n) => [n.x, n.y])).toEqual([[105, -5], [105, 105]]);
    // a tall panel beside two stacked ones: its right side splits where the stack's gap meets it
    const tee = gapGraph([{ x: 0, y: 0, w: 100, h: 210 }, { x: 110, y: 0, w: 100, h: 100 }, { x: 110, y: 110, w: 100, h: 100 }], 5);
    expect(tee.nodes).toHaveLength(8);
    expect(tee.edges).toHaveLength(10);
    expect(tee.nodes.find((n) => n.x === 105 && n.y === 105)?.degree).toBe(3);
    expect(gapGraph([], 5)).toEqual({ nodes: [], edges: [] });
  });
});
