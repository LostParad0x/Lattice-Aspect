import { describe, it, expect, afterEach, vi } from 'vitest';
import { testApp } from './helpers.js';
import { ROOM_LIMITS, type RoomService } from '../orchestration/rooms.js';

/**
 * The room store's bound (package G, item 3). prune() runs on every append; it used to copy and sort every message of
 * every room by age, and filter the messages once per room, before it knew whether anything was over a limit. Now it
 * counts per room in one pass and sorts only when the total is over. The messages, deliveries, rooms and sequence numbers
 * it leaves must be exactly those it left before: the previous prune() is kept below, word for word, as the reference.
 */
const SETTLED = new Set(['finished', 'failed', 'held', 'cancelled', 'unknown']);
type Msg = { seq: number; roomId: string; at: string; author: string; text: string };
type Delivery = { id: string; roomId: string; messageSeq: number; state: string };
type Room = { id: string; archivedAt?: string; teamId?: string };
type State = { rooms: Room[]; messages: Msg[]; deliveries: Delivery[]; nextSeq: Record<string, number> };

/** prune() as it was before package G, over a plain state (the drafts it removes are returned). */
function previousPrune(state: State): string[] {
  const messages = (roomId: string) => state.messages.filter(m => m.roomId === roomId);
  const pinned = new Set(state.deliveries.filter(d => !SETTLED.has(d.state)).map(d => `${d.roomId}:${d.messageSeq}`));
  const drop = new Set<Msg>();
  for (const room of state.rooms) {
    const own = messages(room.id), extra = own.length - ROOM_LIMITS.messagesPerRoom;
    for (const m of own.slice(0, Math.max(0, extra))) if (!pinned.has(`${m.roomId}:${m.seq}`)) drop.add(m);
  }
  let total = state.messages.reduce((n, m) => n + (drop.has(m) ? 0 : m.text.length), 0);
  for (const m of [...state.messages].sort((a, b) => a.at.localeCompare(b.at))) {
    if (total <= ROOM_LIMITS.totalChars) break;
    if (!drop.has(m) && !pinned.has(`${m.roomId}:${m.seq}`)) { drop.add(m); total -= m.text.length; }
  }
  const archived = state.rooms.filter(r => r.archivedAt && !r.teamId).sort((a, b) => b.archivedAt!.localeCompare(a.archivedAt!));
  const gone = new Set(archived.slice(ROOM_LIMITS.archivedRooms).map(r => r.id));
  if (!drop.size && !gone.size) return [];
  state.messages = state.messages.filter(m => !drop.has(m) && !gone.has(m.roomId));
  const kept = new Set(state.messages.map(m => `${m.roomId}:${m.seq}`));
  state.deliveries = state.deliveries.filter(d => !gone.has(d.roomId) && (kept.has(`${d.roomId}:${d.messageSeq}`) || !SETTLED.has(d.state)));
  state.rooms = state.rooms.filter(r => !gone.has(r.id));
  for (const id of gone) delete state.nextSeq[id];
  return [...gone];
}

/** A small seeded generator, so each case is the same on every run. */
function random(seed: number) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }
const BIG = 'x'.repeat(1_000_000);
const iso = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 1000).toISOString();

function build(seed: number, opts: { rooms: number; maxMessages: number; big: number; archived: number }): State {
  const r = random(seed), state: State = { rooms: [], messages: [], deliveries: [], nextSeq: {} };
  for (let i = 0; i < opts.rooms; i++) {
    const id = `room-${i}`, archived = i < opts.archived;
    state.rooms.push({ id, ...(archived ? { archivedAt: iso(Math.floor(r() * 100_000)) } : {}), ...(archived && r() < 0.2 ? { teamId: 'team-1' } : {}) });
    const count = Math.floor(r() * opts.maxMessages);
    for (let seq = 1; seq <= count; seq++) {
      state.messages.push({ seq, roomId: id, at: iso(Math.floor(r() * 100_000)), author: r() < 0.5 ? 'user' : 'claude', text: 'm'.repeat(1 + Math.floor(r() * 40)) });
      if (r() < 0.05) state.deliveries.push({ id: `${id}-${seq}`, roomId: id, messageSeq: seq, state: ['queued', 'sending', 'finished', 'failed', 'held', 'cancelled', 'unknown'][Math.floor(r() * 7)]! });
    }
    state.nextSeq[id] = count + 1;
  }
  // a few big messages, anywhere, to push the total over its limit
  for (let i = 0; i < opts.big; i++) {
    const m = state.messages[Math.floor(r() * state.messages.length)];
    if (m) m.text = BIG;
  }
  // the messages are kept in append order across rooms, not by age
  state.messages.sort(() => r() - 0.5);
  return state;
}

/** Runs the service's prune() over a copy of the state, with every sort as long as the messages counted. */
function prune(rooms: RoomService, state: State): { state: State; longSorts: number } {
  const own = rooms as unknown as { state: State & Record<string, unknown>; prune(): void };
  own.state = { ...own.state, ...structuredClone(state) };
  const length = state.messages.length, sort = Array.prototype.sort;
  let longSorts = 0;
  const spy = vi.spyOn(Array.prototype, 'sort').mockImplementation(function (this: unknown[], compare?: (a: unknown, b: unknown) => number) { if (this.length === length && length > 1) longSorts++; return sort.call(this, compare); });
  try { own.prune(); } finally { spy.mockRestore(); }
  return { state: { rooms: own.state.rooms, messages: own.state.messages, deliveries: own.state.deliveries, nextSeq: own.state.nextSeq }, longSorts };
}

let app: ReturnType<typeof testApp> | undefined;
const rooms = () => (app ??= testApp()).ctx.rooms;
afterEach(() => { vi.restoreAllMocks(); });

describe('the room store\'s bound leaves exactly what it left before', () => {
  // [name, seed, shape, a room over its message limit, the total over its limit]
  const cases: Array<[string, number, Parameters<typeof build>[1], boolean, boolean]> = [
    ['under every limit', 1, { rooms: 30, maxMessages: 200, big: 0, archived: 5 }, false, false],
    ['rooms over their message limit, with pinned messages among their oldest', 2, { rooms: 6, maxMessages: 2600, big: 0, archived: 0 }, true, false],
    ['the total over its limit, pinned messages kept', 3, { rooms: 10, maxMessages: 60, big: 12, archived: 0 }, false, true],
    ['standalone archived rooms over their limit, team rooms kept', 4, { rooms: 40, maxMessages: 20, big: 0, archived: 30 }, false, false],
    ['everything at once', 5, { rooms: 60, maxMessages: 1500, big: 14, archived: 26 }, true, true],
    ['everything at once, another draw', 6, { rooms: 60, maxMessages: 1500, big: 9, archived: 24 }, true, true],
  ];
  it.each(cases)('%s', (_name, seed, opts, overRoom, overTotal) => {
    const state = build(seed, opts), expected = structuredClone(state), gone = previousPrune(expected);
    // the case is what it says it is
    const counts = new Map<string, number>();
    for (const m of state.messages) counts.set(m.roomId, (counts.get(m.roomId) ?? 0) + 1);
    expect([...counts.values()].some(n => n > ROOM_LIMITS.messagesPerRoom)).toBe(overRoom);
    expect(state.messages.reduce((n, m) => n + m.text.length, 0) > ROOM_LIMITS.totalChars).toBe(overTotal);
    const got = prune(rooms(), state);
    expect(got.state.messages).toEqual(expected.messages);
    expect(got.state.deliveries).toEqual(expected.deliveries);
    expect(got.state.rooms).toEqual(expected.rooms);
    expect(got.state.nextSeq).toEqual(expected.nextSeq);
    expect(Object.keys(got.state.nextSeq).filter(id => gone.includes(id))).toEqual([]);
    // the messages are sorted by age at most once, and never when their total is within the limit
    expect(got.longSorts).toBeLessThanOrEqual(overTotal ? 1 : 0);
    if (overTotal && !overRoom) expect(got.longSorts).toBe(1);
  });
});
