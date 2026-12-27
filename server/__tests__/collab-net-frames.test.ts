import { describe, it, expect } from 'vitest';
import { ChannelQueue, FrameKind, FrameReader, NetError, PEER_TRANSITIONS, Slots, backoffDelay, canTransition, compareHello, decodeHello, encodeFrame, encodeHello, isNetError } from '../collab/net/index.js';

/**
 * The peer network layer's pure parts (Shared projects package 2A, 2026-11-22): frames, the size ceiling, bounded
 * queues, coalescing, transfer slots, the hello and the state machine. No libp2p node, no socket and no timer beyond the
 * test's own: this file starts 0 nodes.
 */

const body = (size: number, fill = 7) => new Uint8Array(size).fill(fill);

describe('frames', () => {
  it('round-trips kind, the caller\'s id and the body, across any chunking', () => {
    const frames = [
      encodeFrame({ kind: FrameKind.request, id: 'cmd-01HZX', body: body(10) }, 1024),
      encodeFrame({ kind: FrameKind.message, id: '', body: body(0) }, 1024),
      encodeFrame({ kind: FrameKind.response, id: 'ünïcode-id', body: body(300, 9) }, 1024),
    ];
    const all = new Uint8Array(frames.reduce((sum, frame) => sum + frame.length, 0));
    let at = 0;
    for (const frame of frames) { all.set(frame, at); at += frame.length; }
    for (const step of [1, 3, 7, all.length]) {
      const reader = new FrameReader(1024);
      const out = [];
      for (let offset = 0; offset < all.length; offset += step) out.push(...reader.push(all.subarray(offset, offset + step)));
      expect(out.map((frame) => [frame.kind, frame.id, frame.body.length])).toEqual([[FrameKind.request, 'cmd-01HZX', 10], [FrameKind.message, '', 0], [FrameKind.response, 'ünïcode-id', 300]]);
      expect(reader.pending).toBe(0);
    }
  });

  it('refuses a length prefix above the ceiling as soon as the four bytes are in, holding nothing of the frame', () => {
    const reader = new FrameReader(1024);
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, 2 ** 31);
    expect(() => reader.push(prefix)).toThrow(NetError);
    try { new FrameReader(16).push(prefix); }
    catch (error) { expect(isNetError(error, 'frame-too-large')).toBe(true); }
    expect(reader.pending).toBe(0);
  });

  it('will not build a frame above the ceiling, nor an id over 255 bytes', () => {
    expect(() => encodeFrame({ kind: FrameKind.message, id: '', body: body(1025) }, 1024)).toThrow(/ceiling/);
    expect(() => encodeFrame({ kind: FrameKind.message, id: 'x'.repeat(256), body: body(1) }, 4096)).toThrow(/255/);
  });

  it('refuses an unknown kind or an id that runs past its frame', () => {
    const bad = encodeFrame({ kind: FrameKind.message, id: 'ab', body: body(0) }, 64);
    bad[4] = 99;
    expect(() => new FrameReader(64).push(bad)).toThrow(/kind/);
    const short = encodeFrame({ kind: FrameKind.message, id: 'ab', body: body(0) }, 64);
    short[5] = 40;
    expect(() => new FrameReader(64).push(short)).toThrow(/past the end/);
  });
});

describe('ChannelQueue', () => {
  it('holds at most its capacity, makes the next send wait, and refuses once enough wait', async () => {
    const changes: boolean[] = [];
    const queue = new ChannelQueue({ capacity: 2, maxWaiters: 1, onReady: () => {}, onFullChange: (full) => changes.push(full) });
    const first = queue.enqueue(body(1));
    const second = queue.enqueue(body(1));
    expect(queue.full).toBe(true);
    let thirdQueued = false;
    const third = queue.enqueue(body(1)).then((outcome) => { thirdQueued = true; return outcome; });
    await expect(queue.enqueue(body(1))).rejects.toMatchObject({ code: 'queue-full' });
    expect(queue.waiting).toBe(1);
    queue.shift()!.resolve('sent');
    await expect(first).resolves.toBe('sent');
    await new Promise((resolve) => setImmediate(resolve));
    expect(queue.length).toBe(2);
    queue.shift()!.resolve('sent');
    queue.shift()!.resolve('sent');
    await expect(second).resolves.toBe('sent');
    await expect(third).resolves.toBe('sent');
    expect(thirdQueued).toBe(true);
    expect(changes[0]).toBe(true);
    expect(changes.at(-1)).toBe(false);
  });

  it('coalesces: a newer frame replaces one still waiting, which resolves as superseded', async () => {
    const queue = new ChannelQueue({ capacity: 50, maxWaiters: 0, coalesce: true, onReady: () => {} });
    const ticks = [1, 2, 3, 4, 5].map((n) => queue.enqueue(body(1, n)));
    expect(queue.length).toBe(1);
    const latest = queue.shift()!;
    expect(latest.bytes[0]).toBe(5);
    latest.resolve('sent');
    expect(await Promise.all(ticks)).toEqual(['superseded', 'superseded', 'superseded', 'superseded', 'sent']);
  });

  it('a cancelled waiter leaves the line, and failAll refuses queued frames and waiters alike', async () => {
    const queue = new ChannelQueue({ capacity: 1, maxWaiters: 4, onReady: () => {} });
    const queued = queue.enqueue(body(1));
    const controller = new AbortController();
    const waiting = queue.enqueue(body(1), controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'aborted' });
    expect(queue.waiting).toBe(0);
    const other = queue.enqueue(body(1));
    queue.failAll(new NetError('peer-closed', 'closed'));
    await expect(queued).rejects.toMatchObject({ code: 'peer-closed' });
    await expect(other).rejects.toMatchObject({ code: 'peer-closed' });
  });
});

describe('Slots', () => {
  it('gives out at most max at once, hands a released slot to the next in line, and refuses past the line', async () => {
    const slots = new Slots(2, 1);
    const a = await slots.acquire();
    await slots.acquire();
    let got = false;
    const c = slots.acquire().then((release) => { got = true; return release; });
    await expect(slots.acquire()).rejects.toMatchObject({ code: 'queue-full' });
    a();
    a();
    expect(slots.inUse).toBe(2);
    (await c)();
    expect(got).toBe(true);
    expect(slots.inUse).toBe(1);
  });
});

describe('hello and states', () => {
  it('agrees on the same major, refuses another with both versions named', () => {
    const local = { major: 1, minor: 0, capabilities: ['docs.yjs'] };
    expect(decodeHello(encodeHello(local))).toEqual(local);
    expect(compareHello(local, { major: 1, minor: 7, capabilities: [] })).toEqual({ ok: true });
    expect(compareHello(local, { major: 2, minor: 0, capabilities: [] })).toEqual({ ok: false, reason: 'major-mismatch', local: { major: 1, minor: 0 }, remote: { major: 2, minor: 0 } });
    expect(() => decodeHello(new TextEncoder().encode('{"major":1,"minor":0,"capabilities":["Bad Name"]}'))).toThrow(/capability/);
  });

  it('allows only the transitions it lists, and backs off within its bound', () => {
    expect(canTransition('connected-relay', 'connected-direct')).toBe(true);
    expect(canTransition('reconnecting', 'connecting')).toBe(false);
    for (const [from, targets] of Object.entries(PEER_TRANSITIONS)) expect(targets).not.toContain(from);
    const options = { baseMs: 100, factor: 2, maxMs: 1000, maxAttempts: 5 };
    expect([0, 1, 2, 3, 4, 10].map((attempt) => backoffDelay(attempt, options))).toEqual([100, 200, 400, 800, 1000, 1000]);
  });
});
