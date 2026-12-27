import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { finishOnExit } from '../orchestration/worktrees.js';

/** A process that exits while something else still holds its output pipe: 'close' cannot fire until that holder ends, which is
 * how a finished git stalled a Team Run for its whole two-minute timeout (measured 2026-10-30, 118 s, 1 run in 3). */
const HOLD_MS = 6000;
const holdsThePipe = () => spawn(process.execPath, ['-e', `process.stdout.write('done\\n'); require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${HOLD_MS})'], { stdio: 'inherit', detached: true }).unref();`], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

describe('a finished process whose pipes stay open', () => {
  it('without the helper, close waits for whatever holds the pipe', async () => {
    const child = holdsThePipe(), start = Date.now();
    child.stdout.resume(); child.stderr.resume(); child.stdin.end();
    await new Promise(resolve => child.once('close', resolve));
    expect(Date.now() - start).toBeGreaterThan(HOLD_MS - 1500);
  }, 30000);

  it('with it, close follows the exit shortly, with the output already written and the real exit code', async () => {
    const child = holdsThePipe(), start = Date.now(), out: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b)); child.stderr.resume(); child.stdin.end();
    const clear = finishOnExit(child, 500);
    const code = await new Promise(resolve => child.once('close', resolve));
    clear();
    expect(Date.now() - start).toBeLessThan(HOLD_MS - 1500);
    expect(code).toBe(0);
    expect(Buffer.concat(out).toString()).toBe('done\n');
  }, 30000);

  it('an ordinary process still closes by itself, once', async () => {
    const child = spawn(process.execPath, ['-e', "process.stdout.write('x'); process.exitCode = 3;"], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.resume(); child.stderr.resume(); child.stdin.end();
    let closes = 0; child.on('close', () => { closes += 1; });
    const clear = finishOnExit(child, 200);
    const code = await new Promise(resolve => child.once('close', resolve));
    clear();
    await new Promise(r => setTimeout(r, 400));
    expect(code).toBe(3);
    expect(closes).toBe(1);
  }, 30000);
});
