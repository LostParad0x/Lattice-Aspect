import { describe, expect, it } from 'vitest';
import type { AgentSummary } from '@shared/types';
import { buildCrew, crewSlots, crewWords, slotSeed, stateLine, type Session } from '../crew';

const NOW = Date.parse('2026-11-03T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

/** An observed session as GET /api/agents lists it (only the fields the crew reads). */
function seen(id: string, state: AgentSummary['state'], min: number, extra: Partial<AgentSummary> = {}): AgentSummary {
  return { key: `claude:${id}`, provider: 'claude', sessionId: id, title: `Session ${id}`, origin: 'claude-desktop', state, stateSource: 'claude-cli', lastActivityAt: ago(min), startedAt: ago(min + 60), projectId: 'p1', send: [], canOpenTerminal: false, ...extra } as AgentSummary;
}
/** A managed agent as GET /api/managed/status lists it. */
function managed(id: string, execution: string, min: number, extra: Record<string, unknown> = {}): Session {
  return { id, key: `codex:${id}`, provider: 'codex', title: `Agent ${id}`, projectId: 'p1', execution, updatedAt: ago(min), config: { model: 'gpt-6' }, binding: {}, ...extra } as unknown as Session;
}

describe('the crew counts Robin’s real sessions (2026-11-03)', () => {
  it('shows working for a starting agent only while its own reply is streaming', () => {
    const word = (execution: string, streamingReply?: true) => buildCrew({ agents: [], sessions: [managed('test', execution, 0, { provider: 'claude', streamingReply })], now: NOW }).members[0]?.state;
    expect(word('starting')).toBe('starting');
    expect(word('starting', true)).toBe('working');
    expect(word('awaiting-approval', true)).toContain('approval');
    expect(word('interrupt-requested', true)).toBe('stopping');
    expect(word('finished', true)).toBe('finished');
  });

  it('puts a working Claude desktop session first and counts it, while the twelve October test agents are all finished', () => {
    const october = Array.from({ length: 12 }, (_, i) => managed(`oct${i}`, 'finished', 60 * 24 * 20 + i));
    const crew = buildCrew({ agents: [seen('idle1', 'idle', 30), seen('work1', 'working', 0)], sessions: october, now: NOW });
    expect(crew.members.map((m) => [m.kind, m.sessionKey, m.tone])).toEqual([
      ['session', 'claude:work1', 'busy'],
      ['session', 'claude:idle1', 'idle'],
    ]);
    expect(crew.counts).toEqual({ working: 1, waiting: 0 });
    expect(crew.total).toBe(2);
    // the finished managed agents fold away as older, for a "+N older" fold
    expect(crew.older).toHaveLength(12);
    expect(crewWords({ ...crew, scope: 'all' })).toEqual({ label: '1 working · 2 open', needs: undefined });
    expect(crew.members[0]).toMatchObject({ name: 'Session work1', provider: 'claude', origin: 'claude-desktop', projectId: 'p1', state: 'working', doing: 'desktop app' });
  });

  it('takes observed sessions that are working, or idle or active in the last day, and managed agents in a turn or changed this week', () => {
    const agents = [
      seen('work-old', 'working', 60 * 30),
      seen('idle-day', 'idle', 60 * 23),
      seen('idle-old', 'idle', 60 * 25),
      seen('active', 'active', 1, { provider: 'codex', key: 'codex:active', origin: 'codex-desktop' }),
      seen('ended', 'ended', 5),
      seen('archived', 'idle', 5, { app: { sessionId: 'local_a', archived: true, link: '', current: true } }),
      seen('earlier', 'idle', 5, { app: { sessionId: 'local_b', archived: false, link: '', current: false } }),
      seen('archived-working', 'working', 0, { app: { sessionId: 'local_c', archived: true, link: '', current: true } }),
      // the app's own agents are read from the managed list, never twice
      seen('m-run', 'working', 0, { managedId: 'm-run', key: 'codex:m-run', provider: 'codex', origin: 'agentic-os' }),
      seen('native', 'working', 0, { key: 'codex:native-of-m-week', provider: 'codex' }),
    ];
    const sessions = [managed('m-run', 'running', 60 * 24 * 30), managed('m-week', 'idle', 60 * 24 * 6, { binding: { nativeId: 'native-of-m-week' } }), managed('m-old', 'finished', 60 * 24 * 8), managed('m-gone', 'running', 0, { archivedAt: ago(1) })];
    const crew = buildCrew({ agents, sessions, now: NOW });
    expect(crew.members.map((m) => m.key).sort()).toEqual(['a:m-run', 'a:m-week', 'o:claude:archived-working', 'o:claude:idle-day', 'o:claude:work-old', 'o:codex:active'].sort());
    expect(crew.older.map((s) => s.id)).toEqual(['m-old']);
    expect(crew.counts.working).toBe(3);
  });

  it('shows working first, then waiting, then the most recent, at most twelve, and counts them all', () => {
    const agents = Array.from({ length: 14 }, (_, i) => seen(`s${i}`, 'idle', i + 2));
    const crew = buildCrew({ agents: [...agents, seen('busy', 'working', 50)], sessions: [managed('ask', 'awaiting-approval', 40), managed('ran', 'running', 45)], now: NOW });
    expect(crew.members).toHaveLength(12);
    expect(crew.members.slice(0, 5).map((m) => m.key)).toEqual(['a:ran', 'o:claude:busy', 'a:ask', 'o:claude:s0', 'o:claude:s1']);
    expect(crew.members[2]).toMatchObject({ tone: 'waits', state: 'waiting for you · approval' });
    expect(crew.total).toBe(17);
    expect(crew.counts).toEqual({ working: 2, waiting: 1 });
    expect(crewWords({ ...crew, scope: 'all' })).toEqual({ label: '2 working · 17 open', needs: '1 needs you' });
  });

  it('keeps each member’s slot as the order changes, and gives the cards shown different slots', () => {
    const held = new Map<string, number>();
    const agents = Array.from({ length: 9 }, (_, i) => seen(`k${i}`, 'idle', 10 + i));
    const sessions = [managed('m0', 'idle', 100), managed('m1', 'idle', 120)];
    const first = buildCrew({ agents, sessions, now: NOW, held });
    const slots = new Map(first.members.map((m) => [m.key, m.slot]));
    expect(new Set(slots.values()).size).toBe(first.members.length);
    // a managed agent keeps the slot the roster gives it: its place among the project's managed agents
    expect(slots.get('a:m0')).toBe(0);
    expect(slots.get('a:m1')).toBe(1);
    // the oldest starts working and moves to the front; another goes quiet: nobody changes colour
    const next = agents.map((a, i) => (i === 8 ? { ...a, state: 'working' as const, lastActivityAt: ago(0) } : i === 0 ? { ...a, lastActivityAt: ago(300) } : a));
    const second = buildCrew({ agents: next, sessions, now: NOW, held });
    expect(second.members[0]!.key).toBe('o:claude:k8');
    expect(new Map(second.members.map((m) => [m.key, m.slot]))).toEqual(slots);
    // the same reading on a fresh page gives the same slots (they come from the keys, not from the screen)
    expect(new Map(buildCrew({ agents: next, sessions, now: NOW }).members.map((m) => [m.key, m.slot]))).toEqual(new Map(buildCrew({ agents, sessions, now: NOW }).members.map((m) => [m.key, m.slot])));
  });

  it('gives a newcomer that asks for a held slot the next free one, and the earlier holder keeps its own', () => {
    const held = new Map<string, number>();
    const seed = slotSeed('o:claude:x');
    expect(crewSlots([{ key: 'o:claude:x', seed }], held).get('o:claude:x')).toBe(seed);
    const both = crewSlots([{ key: 'o:new', seed, startedAt: ago(1) }, { key: 'o:claude:x', seed, startedAt: ago(500) }], held);
    expect(both.get('o:claude:x')).toBe(seed);
    expect(both.get('o:new')).toBe((seed + 1) % 12);
    // a managed agent's roster slot comes first
    expect(crewSlots([{ key: 'o:claude:x', seed }, { key: 'a:m', seed, fixed: true }], new Map()).get('o:claude:x')).toBe((seed + 1) % 12);
  });

  it('filters by the workspace’s project, counting the projects a session was associated with by hand', () => {
    const agents = [seen('here', 'working', 0), seen('there', 'working', 0, { projectId: 'p2' }), seen('linked', 'idle', 5, { projectId: 'p2', memberships: [{ projectId: 'p2', basis: 'observed' }, { projectId: 'p1', basis: 'manual' }] })];
    const crew = buildCrew({ agents, sessions: [managed('other', 'running', 0, { projectId: 'p2' })], projectId: 'p1', now: NOW });
    expect(crew.members.map((m) => m.key)).toEqual(['o:claude:here', 'o:claude:linked']);
  });

  it('says it in words: managed only when the numbers count managed agents alone', () => {
    expect(crewWords({ counts: { working: 0, waiting: 0 }, total: 3, scope: 'all' }).label).toBe('None working · 3 open');
    expect(crewWords({ counts: { working: 0, waiting: 0 }, total: 0, scope: 'all' }).label).toBe('No sessions open');
    expect(crewWords({ counts: { working: 1, waiting: 2 }, total: 4, scope: 'managed' })).toEqual({ label: 'Managed: 1 working · 4 open', needs: '2 need you' });
    expect(stateLine({ kind: 'session', state: 'working', lastActivityAt: ago(3) }, NOW)).toBe('working · 3 min');
    expect(stateLine({ kind: 'session', state: 'idle', lastActivityAt: ago(125) }, NOW)).toBe('idle · 2 h');
    expect(stateLine({ kind: 'session', state: 'working', lastActivityAt: ago(0) }, NOW)).toBe('working · now');
    expect(stateLine({ kind: 'teammate', state: 'Working' }, NOW)).toBe('Working');
  });
});
