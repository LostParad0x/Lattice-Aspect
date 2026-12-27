import path from 'node:path';
import type { EventEmitter } from 'node:events';
import type { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeJobs } from '../agents/managed/runtime-job.js';

/**
 * Each job broker reads its own lines (2026-11-20 cross-check, R6). The line buffer was one for every broker the service
 * starts: a broker let go (stopped, or lost) that still wrote part of a line joined it to the next broker's first line, which
 * then failed to parse and was skipped (a lost "ready" left that broker unready for 30 s; a lost answer timed out; a lost
 * exit was never told). The broker is stood in here: spawn is replaced in this file only, and no process is started.
 */
type Broker = EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exitCode: null; signalCode: null; kill: () => boolean; unref: () => void };
const stand = vi.hoisted(() => ({ brokers: [] as Broker[], files: [] as string[] }));
vi.mock('node:child_process', async (original) => {
  const events = await import('node:events'), stream = await import('node:stream');
  return {
    ...await original<object>(),
    spawn: (file: string) => {
      stand.files.push(file);
      const child = Object.assign(new events.EventEmitter(), { stdin: new stream.PassThrough(), stdout: new stream.PassThrough(), stderr: new stream.PassThrough(), exitCode: null, signalCode: null, kill: () => { queueMicrotask(() => child.emit('close', 1, null)); return true; }, unref: () => undefined }) as Broker;
      stand.brokers.push(child);
      return child;
    },
  };
});

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
const jobsMade: Array<InstanceType<typeof RuntimeJobs>> = [];
afterEach(() => { for (const jobs of jobsMade.splice(0)) jobs.stop(); stand.brokers.length = 0; stand.files.length = 0; });

describe('the job broker\'s lines', () => {
  it('a broker let go that still writes part of a line never spoils the next broker\'s lines', async () => {
    const jobs = new RuntimeJobs('win32', 2000); jobsMade.push(jobs);
    const first = jobs.warm();
    await tick();
    const a = stand.brokers[0]!;
    a.stdout.write('{"ready":true}\n');
    expect(await first).toBe(true);
    // let go (Quit, or a test done with it), and it still writes: part of a line
    jobs.stop();
    a.stdout.write('{"event":"exit","key":"gone","nonce":"n","co');
    await tick();
    const second = jobs.warm();
    await tick();
    const b = stand.brokers[1]!;
    b.stdout.write('{"ready":true}\n');
    expect(await Promise.race([second, new Promise(resolve => setTimeout(() => resolve('not ready after 2 s'), 2000))])).toBe(true);
    // a request asked of the new broker is answered by it
    const line = new Promise<string>(resolve => b.stdin.once('data', (chunk) => resolve(String(chunk))));
    const asked = jobs.describe(77);
    const request = JSON.parse(await line) as { id: number; op: string };
    expect(request.op).toBe('describe');
    // the rest of the old broker's line comes first: read as its own (an exit from a broker no longer in use tells nothing)
    a.stdout.write('de":0}\n');
    b.stdout.write(`${JSON.stringify({ id: request.id, ok: true, value: { pid: 77, createdAt: '133700000000000077', role: 'other', state: 'running' } })}\n`);
    expect(await asked).toMatchObject({ pid: 77, role: 'other' });
    // only the stood-in broker was "started"
    expect(stand.files.map(f => path.basename(f).toLowerCase())).toEqual(['powershell.exe', 'powershell.exe']);
  });
});
