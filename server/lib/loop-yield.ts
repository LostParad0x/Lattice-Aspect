/**
 * Giving the event loop back during a long piece of synchronous work (upgrade plan 1.4, 2026-11-10).
 *
 * One setImmediate is not always a turn for timers. Code that runs as a file read finishes runs in the loop's poll phase,
 * and an immediate queued from there runs in the check phase of the same iteration, before that iteration's timers: the
 * work on either side of it runs as one piece. The agents list did exactly that. After its 8 MB look back it parsed for
 * 8 ms, paused, and parsed 8 ms more with no timer in between: about 21 ms in one piece on an idle PC, which its test
 * (server/__tests__/agents-list-yields.test.ts, bound 50 ms) saw as 55 to 72 ms on a busy one. An immediate queued from
 * inside another immediate runs in the next iteration, and the timers phase comes before it, so two hops let due timers
 * and waiting requests in from whichever phase the work was in (measured on Node 26: a timer due before the pause ran
 * before two hops in 5 of 5 tries from the poll phase and before one hop in 0 of 5; from the check phase one hop was
 * enough).
 */

// Taken when this file loads, as the agents list takes its own: a test that fakes the timers must not hold a scan for
// ever, and a faked clock must not make every slice look used up, or never.
const immediate = setImmediate;
const clock = performance.now.bind(performance);

/** How much work a slice holds before the loop is given back. */
export const LOOP_SLICE_MS = 8;

/** Resolves once the event loop has come round through its timers phase, so due timers and waiting requests have run. */
export function nextLoopTurn(): Promise<void> {
  return new Promise<void>((resolve) => immediate(() => immediate(resolve)));
}

/**
 * A long piece of work cut into slices of time. The slice is `due` once `sliceMs` have passed since it began, since its
 * last pause or since it was restarted, whatever ran in between (the splitting and searching of what a read brought count
 * as well as parsing), and `pause` gives the loop a turn and begins the next slice. Checked after each small step, it
 * keeps every stretch that holds the loop to about `sliceMs`, or one step when a single step runs longer.
 */
export class LoopSlice {
  private readonly sliceMs: number;
  private since = clock();

  constructor(sliceMs = LOOP_SLICE_MS) {
    this.sliceMs = sliceMs;
  }

  get due(): boolean {
    return clock() - this.since >= this.sliceMs;
  }

  async pause(): Promise<void> {
    await nextLoopTurn();
    this.since = clock();
  }

  async pauseIfDue(): Promise<void> {
    if (this.due) await this.pause();
  }

  /**
   * Begins a new slice without a pause, for a caller about to await a file read: the answer to a read comes in a later
   * poll phase than the one that asked, and the timers phase comes between, so the read gives the loop its turn.
   */
  restart(): void {
    this.since = clock();
  }
}
