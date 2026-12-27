import { describe, expect, it } from 'vitest';
import type { ManagedEvent, ManagedSnapshot } from '@shared/unified';
import { LIVE_EXPIRE_MS } from '@shared/live';
import { CAP, mergeEvents, mergeSnapshot, Provisional, withStreamEvents } from '../session-cache';
import { continueRows, managedRows, rowState, shownRows } from '../steps';

// A managed conversation's cache on the page (package A, 2026-11-12): the poll and the push stream merged, provisional
// events kept apart, and transcript rows that stay put while a reply streams.

const ev = (seq: number, kind: ManagedEvent['kind'], text: string, extra: Partial<ManagedEvent> = {}): ManagedEvent => ({ seq, id: `g:${seq}`, sessionId: 's', generation: 'g', kind, text, observedAt: '2026-11-12T10:00:00Z', ...extra });
const snap = (events: ManagedEvent[], cursor: number, extra: Partial<ManagedSnapshot> = {}) => ({ session: { execution: 'running' }, actions: [], requests: [], events, cursor, reset: false, hasMore: false, ...extra }) as unknown as ManagedSnapshot;
const provisional = (text: string, actionId = 'a1', itemId = 'm1') => ({ sessionId: 's', generation: 'g', observedAt: '2026-11-12T10:00:01Z', kind: 'text' as const, text, actionId, itemId });

describe('the conversation cache (package A)', () => {
  it('keeps each event once, in seq order, whichever of the poll and the stream brought it first', () => {
    const a = [ev(1, 'user', 'hi'), ev(2, 'text', 'Hel')];
    const appended = mergeEvents(a, [ev(3, 'text', 'lo')]);
    expect(appended.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(mergeEvents(appended, [ev(2, 'text', 'Hel'), ev(3, 'text', 'lo'), ev(4, 'text', '!')]).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(mergeEvents(a, [])).toBe(a);
    const many = Array.from({ length: CAP + 10 }, (_, i) => ev(i + 1, 'text', 'x'));
    expect(mergeEvents([], many)).toHaveLength(CAP);
  });

  it('moves the cursor only forward, and starts again from a snapshot that says reset', () => {
    const held = snap([ev(5, 'text', 'a'), ev(6, 'text', 'b')], 6);
    // a poll that began before the stream's last event: merged, the cursor stays where the stream left it
    const polled = mergeSnapshot(held, snap([ev(5, 'text', 'a')], 5));
    expect(polled.cursor).toBe(6);
    expect(polled.events.map((e) => e.seq)).toEqual([5, 6]);
    const reset = mergeSnapshot(held, snap([ev(40, 'text', 'z')], 40, { reset: true }));
    expect(reset.events.map((e) => e.seq)).toEqual([40]);
    expect(reset.cursor).toBe(40);
    const streamed = withStreamEvents(held, [ev(7, 'text', 'c')], 8);
    expect(streamed.cursor).toBe(8);
    expect(streamed.events.at(-1)!.seq).toBe(7);
    expect(withStreamEvents(held, [], 6)).toBe(held);
  });

  it('holds provisional events apart until the journal covers them, a new stream drops them, or they expire', () => {
    let now = 0;
    const p = new Provisional(() => 'boot', () => now);
    p.add(1, provisional('Hel')); p.add(2, provisional('lo'));
    expect(p.events().map((e) => [e.text, e.seq, e.id])).toEqual([['Hel', 0, 'live:boot:1'], ['lo', 0, 'live:boot:2']]);
    p.cover(1);
    expect(p.events().map((e) => e.text)).toEqual(['lo']);
    now = LIVE_EXPIRE_MS + 1;
    expect(p.events()).toEqual([]);
    p.add(3, provisional('again')); p.clear();
    expect(p.size).toBe(0);
  });
});

describe('transcript rows while a reply streams (package A)', () => {
  const journal = [ev(1, 'user', 'Fix the router', { actionId: 'a1' }), ev(2, 'text', 'Looking ', { actionId: 'a1', itemId: 'm1' })];

  it('adds the stream\'s provisional text to the reply\'s own row, whose key stays when the journal\'s copy replaces it', () => {
    const base = rowState(journal, true);
    const streaming = shownRows(continueRows(base, [{ ...provisional('at it'), seq: 0, id: 'live:b:1' }], true));
    expect(streaming.map((r) => ('steps' in r ? 'steps' : `${r.key}=${r.text}`))).toEqual(['u:a1=Fix the router', 't:a1:1=Looking at it']);
    const settled = managedRows([...journal, ev(3, 'text', 'at it', { actionId: 'a1', itemId: 'm1' })], true);
    expect(settled.map((r) => ('steps' in r ? 'steps' : `${r.key}=${r.text}`))).toEqual(['u:a1=Fix the router', 't:a1:1=Looking at it']);
    // continuing never touches the journal's own state
    expect(shownRows(base).map((r) => ('steps' in r ? '' : r.text))).toEqual(['Fix the router', 'Looking ']);
  });

  it('works out the same rows incrementally as from scratch', () => {
    const events = [...journal, ev(3, 'tool', 'Read', { actionId: 'a1', itemId: 't1', detail: { phase: 'proposed', name: 'Read', arguments: { file_path: 'a.ts' } } }), ev(4, 'tool', 'ok', { actionId: 'a1', itemId: 't1', detail: { phase: 'completed', name: 'Read' } }), ev(5, 'text', 'Done.', { actionId: 'a1', itemId: 'm2' })];
    for (let cut = 0; cut <= events.length; cut++) expect(shownRows(continueRows(rowState(events.slice(0, cut), true), events.slice(cut), true))).toEqual(managedRows(events, true));
  });

  it('shows a message queued while a turn runs after that turn\'s reply, not inside it, and in its place once its turn begins', () => {
    const running = [ev(1, 'user', 'first', { actionId: 'a1' }), ev(2, 'text', 'Part one, ', { actionId: 'a1' }), ev(3, 'user', 'queued', { actionId: 'a2' }), ev(4, 'text', 'part two.', { actionId: 'a1' })];
    expect(managedRows(running, true).map((r) => ('steps' in r ? '' : r.text))).toEqual(['first', 'Part one, part two.', 'queued']);
    const next = [...running, ev(5, 'state', 'working', { actionId: 'a2' }), ev(6, 'text', 'Answer two.', { actionId: 'a2' })];
    expect(managedRows(next, true).map((r) => ('steps' in r ? '' : r.text))).toEqual(['first', 'Part one, part two.', 'queued', 'Answer two.']);
    // a message whose turn never reported anything keeps its place before a later message's turn
    const failed = [ev(1, 'user', 'never ran', { actionId: 'x' }), ev(2, 'user', 'later', { actionId: 'y' }), ev(3, 'text', 'Reply.', { actionId: 'y' })];
    expect(managedRows(failed, true).map((r) => ('steps' in r ? '' : r.text))).toEqual(['never ran', 'later', 'Reply.']);
  });
});
