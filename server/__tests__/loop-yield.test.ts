import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LoopSlice, nextLoopTurn } from '../lib/loop-yield.js';

/**
 * Giving the loop back (upgrade plan 1.4, 2026-11-10). A pause must let a timer that is due run before the work goes
 * on, from whichever phase of the loop the work is in. Right after a file read finishes is the case one setImmediate
 * missed: the agents list ran two 8 ms slices of parsing back to back there (agents-list-yields.test.ts).
 */
const realTimeout = setTimeout;
const here = fileURLToPath(import.meta.url);
const busy = (ms: number) => { const t = performance.now(); while (performance.now() - t < ms) { /* hold the loop */ } };

/** Whether a timer that fell due while the loop was held has run once `pause` resolves. */
async function dueTimerRanBefore(pause: () => Promise<void>): Promise<boolean> {
  let fired = false;
  realTimeout(() => { fired = true; }, 1);
  busy(4);
  await pause();
  return fired;
}

afterEach(() => { vi.useRealTimers(); });

describe('nextLoopTurn', () => {
  it('lets a due timer run first when asked right after a file read (the poll phase)', async () => {
    for (let round = 0; round < 3; round++) {
      await fs.promises.readFile(here);
      expect(await dueTimerRanBefore(nextLoopTurn)).toBe(true);
    }
  });

  it('lets a due timer run first when asked from inside an immediate (the check phase)', async () => {
    for (let round = 0; round < 3; round++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await dueTimerRanBefore(nextLoopTurn)).toBe(true);
    }
  });

  it('still ends while a test fakes the timers', async () => {
    vi.useFakeTimers();
    const ended = await Promise.race([nextLoopTurn().then(() => 'ended'), new Promise<string>((resolve) => realTimeout(() => resolve('held'), 2000))]);
    expect(ended).toBe('ended');
  });
});

describe('LoopSlice', () => {
  it('is due once its time has run, and a pause begins a new slice', async () => {
    const slice = new LoopSlice(5);
    expect(slice.due).toBe(false);
    busy(6);
    expect(slice.due).toBe(true);
    await slice.pause();
    expect(slice.due).toBe(false);
  });

  it('restart begins a new slice at once, without a turn of the loop', () => {
    const slice = new LoopSlice(5);
    busy(6);
    expect(slice.due).toBe(true);
    slice.restart();
    expect(slice.due).toBe(false);
  });

  it('pauseIfDue gives the loop no turn before the slice is used up, and a full turn after', async () => {
    let immediateRan = false;
    setImmediate(() => { immediateRan = true; });
    await new LoopSlice(60_000).pauseIfDue();
    expect(immediateRan).toBe(false);
    await fs.promises.readFile(here);
    const slice = new LoopSlice(2);
    expect(await dueTimerRanBefore(() => slice.pauseIfDue())).toBe(true);
    expect(slice.due).toBe(false);
  });
});
