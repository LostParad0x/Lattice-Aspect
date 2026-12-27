import { describe, expect, it } from 'vitest';
import { ENDED_RECENT_MS, KEEP_MAX, agentsAsk, shortAgents } from './agents-list.js';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const row = (key: string, state: 'working' | 'idle' | 'active' | 'ended', hoursAgo: number | undefined, managedId?: string) => ({ key, state, ...(hoursAgo === undefined ? {} : { lastActivityAt: new Date(NOW - hoursAgo * HOUR).toISOString() }), ...(managedId ? { managedId } : {}) });

describe('the short agents list', () => {
  const all = [
    row('claude:working-old', 'working', 300),
    row('claude:idle-old', 'idle', 300),
    row('codex:active', 'active', 0),
    row('claude:ended-3h', 'ended', 3),
    row('claude:ended-23h', 'ended', 23.9),
    row('claude:ended-25h', 'ended', 25),
    row('codex:ended-10d', 'ended', 240),
    row('codex:managed-30d', 'ended', 720, 'managed-30d'),
    row('claude:ended-no-time', 'ended', undefined),
    row('claude:Ended-Mixed-Case', 'ended', 400),
  ];

  it('keeps every session that has not ended, every managed one, and the observed ones that ended within a day', () => {
    const short = shortAgents(all, NOW);
    expect(short.agents.map((a) => a.key)).toEqual(['claude:working-old', 'claude:idle-old', 'codex:active', 'claude:ended-3h', 'claude:ended-23h', 'codex:managed-30d', 'claude:ended-no-time']);
    expect(short.endedOmitted).toBe(3);
    expect(short.endedSince).toBe(new Date(NOW - ENDED_RECENT_MS).toISOString());
    // the rows are the list's own, in its order
    expect(short.agents[0]).toBe(all[0]);
  });

  it('keeps a session the asker names, whatever its age and however its key is cased', () => {
    const short = shortAgents(all, NOW, ['codex:ended-10d', 'CLAUDE:ended-mixed-case', 'claude:not-in-the-list']);
    expect(short.agents.map((a) => a.key)).toContain('codex:ended-10d');
    expect(short.agents.map((a) => a.key)).toContain('claude:Ended-Mixed-Case');
    expect(short.endedOmitted).toBe(1);
    // the order is still the list's
    expect(short.agents.map((a) => a.key)).toEqual(all.map((a) => a.key).filter((k) => k !== 'claude:ended-25h'));
  });

  it('leaves nothing out of a list with nothing old in it', () => {
    const live = all.filter((a) => a.state !== 'ended');
    expect(shortAgents(live, NOW)).toMatchObject({ agents: live, endedOmitted: 0 });
  });
});

describe('what the request asks for', () => {
  it('is the full list unless ended=recent is said', () => {
    expect(agentsAsk(undefined, undefined)).toBeUndefined();
    expect(agentsAsk('all', undefined)).toBeUndefined();
    // keep means nothing for the full list
    expect(agentsAsk(undefined, 'claude:abc')).toBeUndefined();
    expect(agentsAsk('recent', undefined)).toEqual({ keep: [] });
    expect(agentsAsk('recent', '')).toEqual({ keep: [] });
    expect(agentsAsk('recent', 'claude:0a1b2c3d-0000-4000-8000-000000000001,codex:abc_DEF-9')).toEqual({ keep: ['claude:0a1b2c3d-0000-4000-8000-000000000001', 'codex:abc_DEF-9'] });
  });

  it('refuses a value it does not know', () => {
    const refused = (ended: string | undefined, keep: string | undefined) => { try { agentsAsk(ended, keep); return undefined; } catch (e) { return (e as { code?: string }).code; } };
    expect(refused('sometimes', undefined)).toBe('BAD_REQUEST');
    expect(refused('', undefined)).toBe('BAD_REQUEST');
    expect(refused('recent', '../secrets')).toBe('BAD_REQUEST');
    expect(refused('recent', 'claude:abc,')).toBe('BAD_REQUEST');
    expect(refused('recent', 'claude:a b')).toBe('BAD_REQUEST');
    expect(refused('recent', Array.from({ length: KEEP_MAX + 1 }, (_, i) => `claude:s${i}`).join(','))).toBe('BAD_REQUEST');
    expect(refused('recent', Array.from({ length: KEEP_MAX }, (_, i) => `claude:s${i}`).join(','))).toBeUndefined();
  });
});
