import { describe, expect, it } from 'vitest';
import { actionReplyText, liveQuery } from '@shared/live';
import { parseSse } from '../live';

// The page's push stream (package A, 2026-11-12): what it asks for, and how it reads what comes back.
describe('the live stream on the page', () => {
  it('reads complete events across chunk boundaries and skips the heartbeat', () => {
    const wire = 'event: hello\ndata: {"boot":"b1","heartbeatMs":15000}\n\n: hb\n\nevent: live\ndata: {"s":"x","l":3,"e":{"kind":"text","text":"Hel"}}\n\nevent: cov';
    const first = parseSse(wire);
    expect(first.messages).toEqual([{ type: 'hello', boot: 'b1', heartbeatMs: 15000 }, { type: 'live', s: 'x', l: 3, e: { kind: 'text', text: 'Hel' } }]);
    expect(first.rest).toBe('event: cov');
    const second = parseSse(`${first.rest}ered\r\ndata: {"through":3}\r\n\r\n`);
    expect(second).toEqual({ messages: [{ type: 'covered', through: 3 }], rest: '' });
    expect(parseSse('event: live\ndata: {not json}\n\n').messages).toEqual([]);
  });

  it('asks for each conversation from its cursor, and for rooms and teams by id', () => {
    expect(liveQuery({ sessions: [{ id: 'a'.repeat(32), cursor: 12 }, { id: 'b'.repeat(32), cursor: 0 }], rooms: ['c'.repeat(32)], teams: ['d'.repeat(32)] }))
      .toBe(`/api/live?s=${'a'.repeat(32)}%3A12&s=${'b'.repeat(32)}%3A0&r=${'c'.repeat(32)}&t=${'d'.repeat(32)}`);
    expect(liveQuery({ sessions: [] })).toBe('/api/live');
  });

  it('joins a reply being written as the room will post it', () => {
    const e = (text: string, itemId?: string, actionId = 'a', kind: 'text' | 'tool' = 'text') => ({ actionId, kind, itemId, text });
    expect(actionReplyText([e('Looking'), e(' now', 'm1'), e('Read', 't', 'a', 'tool'), e('Found it.', 'm2'), e('other', undefined, 'b')], 'a')).toBe('Looking now\n\nFound it.');
  });
});
