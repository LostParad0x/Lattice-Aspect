import { describe, expect, it } from 'vitest';
import type { AgentSummary } from '@shared/types';
import { buildCrew, lookingAt, unseenTurn, type Session } from '../crew';

/** Done until seen in the crew (2026-11-06, Herdr H4): "finished · new" after waiting, and what counts as looking. */

const NOW = Date.parse('2026-11-06T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
function managed(id: string, execution: string, min: number): Session {
  return { id, key: `codex:${id}`, provider: 'codex', title: `Agent ${id}`, projectId: 'p1', execution, updatedAt: ago(min), config: { model: 'gpt-6' }, binding: {} } as unknown as Session;
}
function observed(id: string, min: number): AgentSummary {
  return { key: `claude:${id}`, provider: 'claude', sessionId: id, title: `Session ${id}`, origin: 'claude-desktop', state: 'idle', stateSource: 'claude-cli', lastActivityAt: ago(min), startedAt: ago(min + 60), projectId: 'p1', send: [], canOpenTerminal: false } as AgentSummary;
}

describe('finished · new in the crew', () => {
  it('shows an agent with an unseen ended turn as "finished · new", after waiting for you and before the rest', () => {
    const sessions = [managed('recent', 'idle', 1), managed('done', 'idle', 30), managed('ask', 'awaiting-input', 40), managed('ran', 'running', 50), managed('broke', 'failed', 20)];
    const marks = { 'codex:done': { turn: 2, seenTurn: 1, state: 'done' as const }, 'codex:broke': { turn: 1, seenTurn: 0, state: 'failed' as const }, 'codex:recent': { turn: 3, seenTurn: 3, state: 'done' as const }, 'codex:ran': { turn: 1, seenTurn: 0, state: 'done' as const } };
    const crew = buildCrew({ sessions, agents: [observed('watched', 2)], now: NOW, marks });
    expect(crew.members.map((m) => [m.key, m.state])).toEqual([
      ['a:ran', 'working'],
      ['a:ask', 'waiting for you · answer'],
      ['a:broke', 'failed · new'],
      ['a:done', 'finished · new'],
      ['a:recent', 'idle'],
      ['o:claude:watched', 'idle'],
    ]);
    // "new" is not counted as working or waiting
    expect(crew.counts).toEqual({ working: 1, waiting: 1 });
    expect(crew.members.find((m) => m.key === 'a:done')!.fresh).toBe(true);
  });

  it('without marks, or once seen, nothing is new and the order is as before', () => {
    const sessions = [managed('a', 'idle', 30), managed('b', 'idle', 5)];
    const before = buildCrew({ sessions, now: NOW });
    expect(before.members.map((m) => m.key)).toEqual(['a:b', 'a:a']);
    expect(buildCrew({ sessions, now: NOW, marks: { 'codex:a': { turn: 1, seenTurn: 1 } } }).members.map((m) => [m.key, m.state])).toEqual([['a:b', 'idle'], ['a:a', 'idle']]);
    // an agent in a turn is never new, whatever its mark
    expect(unseenTurn(managed('c', 'running', 1), { 'codex:c': { turn: 4, seenTurn: 0 } })).toBeUndefined();
  });
});

describe('what counts as looking at a conversation', () => {
  const panel = { type: 'conversation', params: { sessionKey: 'codex:done' } };
  it('a Conversation panel drawn in a shown, focused window, and nothing else', () => {
    expect(lookingAt({ ...panel, visible: true, windowVisible: true, focused: true })).toBe('codex:done');
    // a tab behind another, a minimized or hidden window, an unfocused (covered) window: says nothing, clears nothing
    expect(lookingAt({ ...panel, visible: false, windowVisible: true, focused: true })).toBeUndefined();
    expect(lookingAt({ ...panel, visible: true, windowVisible: false, focused: true })).toBeUndefined();
    expect(lookingAt({ ...panel, visible: true, windowVisible: true, focused: false })).toBeUndefined();
    // another kind of panel, or a conversation panel that has not picked a session
    expect(lookingAt({ type: 'activity', params: { sessionKey: 'codex:done' }, visible: true, windowVisible: true, focused: true })).toBeUndefined();
    expect(lookingAt({ type: 'conversation', params: {}, visible: true, windowVisible: true, focused: true })).toBeUndefined();
  });
});
