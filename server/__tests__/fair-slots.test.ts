import { describe, it, expect } from 'vitest';
import { Cancelled, FairSlots, type Release } from '../orchestration/fair-slots.js';

/**
 * Fair admission: FIFO within a project, round robin across projects, a live limit that never preempts, and no slot lost
 * to a cancelled waiter. Adapted from Orgtree's tests/test_turnslots.py (MIT, see THIRD_PARTY_NOTICES.md), including its
 * point that a fairness test that has never failed may be asserting nothing: the ordering checks also run against two
 * deliberately broken schedulers (newest first, and one queue that ignores projects), and must catch both.
 */

/** Mutant: newest waiter first. */
class LifoSlots extends FairSlots {
  protected override dispatch(): void {
    while (this.heldN < this.limitN) {
      const key = this.nextKey();
      if (key === undefined) return;
      const t = this.queues.get(key)!.pop()!;
      t.granted = true;
      this.heldN++;
      this.lastKey = key;
      t.resolve(this.releaser());
    }
  }
}

/** Mutant: one global FIFO, projects ignored. */
class KeyBlindSlots extends FairSlots {
  override acquire(_key: string, opts?: Parameters<FairSlots['acquire']>[1]) {
    return super.acquire('*', opts);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * Hold the only slot as `first`, queue `waiters` [(key, label)] in exactly that order, then release one at a time and
 * return the order the waiters were admitted in.
 */
async function admissionOrder(slots: FairSlots, first: string, waiters: Array<[string, string]>): Promise<string[]> {
  slots.setLimit(1);
  const firstRelease = slots.tryAcquire(first);
  expect(firstRelease, 'positive control: the first holder is admitted').toBeTypeOf('function');
  const order: string[] = [];
  const releases = new Map<string, Release>();
  const done = waiters.map(([key, label], n) => {
    const p = slots.acquire(key).then((release) => {
      order.push(label);
      releases.set(label, release);
    });
    expect(slots.snapshot().waiting, 'positive control: waiter queued').toBe(n + 1);
    return p;
  });
  firstRelease!();
  for (let k = 0; k < waiters.length; k++) {
    for (let spins = 0; order.length <= k && spins < 50; spins++) await tick();
    if (order.length <= k) break;
    releases.get(order[k]!)!();
  }
  await Promise.all(done);
  return order;
}

const FIFO_CASE: [string, Array<[string, string]>] = ['a', [['a', 'a1'], ['a', 'a2'], ['a', 'a3'], ['a', 'a4']]];
const FIFO_WANT = ['a1', 'a2', 'a3', 'a4'];
// project a (served last: it held the slot) has three waiters queued before b's and c's single ones
const FAIR_CASE: [string, Array<[string, string]>] = ['a', [['a', 'a1'], ['a', 'a2'], ['a', 'a3'], ['b', 'b1'], ['c', 'c1'], ['a', 'a4']]];
const FAIR_WANT = ['b1', 'c1', 'a1', 'a2', 'a3', 'a4'];

describe('fair slots: ordering', () => {
  it('is first come, first served within one project', async () => {
    expect(await admissionOrder(new FairSlots(1), ...FIFO_CASE)).toEqual(FIFO_WANT);
  });

  it('takes turns across projects, so a quiet project is not held behind a busy one', async () => {
    const order = await admissionOrder(new FairSlots(1), ...FAIR_CASE);
    expect(order).toEqual(FAIR_WANT);
    expect(order.indexOf('b1')).toBeLessThan(order.indexOf('a1'));
    expect(order.indexOf('c1')).toBeLessThan(order.indexOf('a1'));
  });

  it('catches a newest-first scheduler', async () => {
    expect(await admissionOrder(new LifoSlots(1), ...FIFO_CASE)).not.toEqual(FIFO_WANT);
    expect(await admissionOrder(new LifoSlots(1), ...FAIR_CASE)).not.toEqual(FAIR_WANT);
  });

  it('catches a scheduler that ignores projects', async () => {
    const order = await admissionOrder(new KeyBlindSlots(1), ...FAIR_CASE);
    expect(order).not.toEqual(FAIR_WANT);
    expect(order.indexOf('a1'), 'the project-blind mutant really does starve b behind a').toBeLessThan(order.indexOf('b1'));
  });
});

describe('fair slots: behaviour', () => {
  it('cancels a waiter at once, takes it out of the queue and leaks nothing', async () => {
    const slots = new FairSlots(1);
    const held = slots.tryAcquire('a')!;
    const ctl = new AbortController();
    const waiting = slots.acquire('b', { signal: ctl.signal });
    expect(slots.snapshot().waiting).toBe(1);
    ctl.abort();
    await expect(waiting).rejects.toBeInstanceOf(Cancelled);
    expect(slots.snapshot()).toEqual({ name: 'slots', limit: 1, held: 1, waiting: 0, waitingByKey: {} });
    held();
    expect(slots.snapshot().held).toBe(0);
  });

  it('hands the slot on when a waiter is granted and cancelled at the same moment', async () => {
    const slots = new FairSlots(0);
    const ctl = new AbortController();
    const out: string[] = [];
    const a = slots.acquire('a', { signal: ctl.signal }).then(
      () => out.push('a entered'),
      (e) => out.push(e instanceof Cancelled ? 'a cancelled' : 'a error'),
    );
    let bRelease: Release | undefined;
    const b = slots.acquire('b').then((r) => {
      bRelease = r;
      out.push('b entered');
    });
    expect(slots.snapshot().waiting).toBe(2);
    // grant a's ticket and cancel it in the same synchronous step
    slots.setLimit(1);
    ctl.abort();
    await Promise.all([a, b]);
    expect(out.sort()).toEqual(['a cancelled', 'b entered']);
    expect(slots.snapshot().held).toBe(1);
    bRelease!();
    expect(slots.snapshot().held).toBe(0);
  });

  it('admits waiters when the limit is raised and never preempts when it is lowered', async () => {
    const slots = new FairSlots(1);
    const first = slots.tryAcquire('a')!;
    const got: Release[] = [];
    const waits = ['b', 'c'].map((k) => slots.acquire(k).then((r) => got.push(r)));
    expect(slots.snapshot().waiting).toBe(2);
    slots.setLimit(3);
    await Promise.all(waits);
    expect(slots.snapshot().held).toBe(3);
    slots.setLimit(1); // never preempts
    expect(slots.snapshot().held).toBe(3);
    got[0]!();
    got[1]!();
    let late = false;
    const d = slots.acquire('d').then((r) => {
      late = true;
      return r;
    });
    await tick();
    expect(late, 'still at the lowered limit: nobody new admitted').toBe(false);
    first();
    (await d)();
    expect(late).toBe(true);
    expect(slots.snapshot().held).toBe(0);
  });

  it('refuses an interactive send rather than letting it jump the queue', async () => {
    const slots = new FairSlots(1);
    const held = slots.tryAcquire('a')!;
    expect(slots.tryAcquire('b')).toBeUndefined();
    const queued = slots.acquire('b');
    held();
    const r = await queued;
    expect(slots.tryAcquire('c'), 'the slot went to the waiter, not to the newcomer').toBeUndefined();
    r();
    const now = slots.tryAcquire('c');
    expect(now).toBeTypeOf('function');
    now!();
  });

  it('releases only once, however often release is called', () => {
    const slots = new FairSlots(2);
    const r = slots.tryAcquire('a')!;
    slots.tryAcquire('b');
    r();
    r();
    expect(slots.snapshot().held).toBe(1);
  });

  it('reports when a caller has to wait and where it stands', async () => {
    const slots = new FairSlots(1);
    const held = slots.tryAcquire('a')!;
    const seen: number[] = [];
    const p1 = slots.acquire('p', { onQueued: (i) => seen.push(i.positionInKey) });
    const p2 = slots.acquire('p', { onQueued: (i) => seen.push(i.positionInKey) });
    expect(seen).toEqual([1, 2]);
    expect(slots.waitingFor('p')).toBe(2);
    held();
    (await p1)();
    (await p2)();
  });

  it('admits nobody while it is closed (the pause, upgrade plan 1.2), preempts nobody, and admits the waiters in order when it opens', async () => {
    const slots = new FairSlots(2, 't');
    let closed = false;
    slots.closed = () => closed;
    const holder = await slots.acquire('a');
    closed = true;
    // a free slot is handed to nobody: not to an interactive send, not to a waiter
    expect(slots.tryAcquire('a')).toBeUndefined();
    const order: string[] = [];
    const first = slots.acquire('a').then((r) => { order.push('first'); return r; });
    const second = slots.acquire('a').then((r) => { order.push('second'); return r; });
    await tick();
    expect(order).toEqual([]);
    expect(slots.snapshot()).toMatchObject({ held: 1, waiting: 2 });
    // the holder is untouched, and its slot coming back admits nobody either
    holder();
    await tick();
    expect(order).toEqual([]);
    expect(slots.snapshot()).toMatchObject({ held: 0, waiting: 2 });
    // a waiter cancelled while it is closed still leaves without a slot
    const gone = new AbortController();
    const third = slots.acquire('c', { signal: gone.signal });
    gone.abort();
    await expect(third).rejects.toBeInstanceOf(Cancelled);
    expect(slots.snapshot()).toMatchObject({ waiting: 2 });
    // opening by itself admits nobody until whoever opened it says so
    closed = false;
    await tick();
    expect(order).toEqual([]);
    slots.kick();
    const releases: Release[] = await Promise.all([first, second]);
    expect(order).toEqual(['first', 'second']);
    expect(slots.snapshot()).toMatchObject({ held: 2, waiting: 0 });
    for (const release of releases) release();
    expect(slots.snapshot()).toMatchObject({ held: 0, waiting: 0 });
  });
});
