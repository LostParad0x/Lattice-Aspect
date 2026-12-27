import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { inspectOnce, inspectWindowsProcess, type ProcessObservation } from '../agents/managed/windows-process.js';
import { IDENTIFY_EXIT_MS, ownedProcess } from '../agents/managed/owned-process.js';
import { KeptProcesses, type KeptJobs } from '../agents/managed/kept-processes.js';
import type { KeptProcess, OwnedProcessIdentity } from '../../shared/unified.js';

/**
 * Open fault 1 (2026-11-23): a full check failed one process-starting test per run. Measured by scripts/identity-probe.ts: a
 * process that has ended but that something still holds (its console host for up to about 0.4 s after Node saw it close,
 * under load) answers its creation time, its end and its exit code, never its image (ERROR_GEN_FAILURE, 31); the broker read
 * the image first and called it inaccessible, so the kept-processes restart settle turned a provably ended process unproven,
 * and a runtime that ended before its identity was read could withhold input on an exit Node had not yet told.
 *
 * Here an ended process is kept held on purpose: its job is attached through the broker (runtime-job.ts own), which holds the
 * process until the job is let go. Caps: one node child at a time (with its console host), the service's one broker and two
 * one-shot PowerShells; every child ends when its input ends; each test has its own limit and afterAll stops the broker.
 */
const NODE = fs.realpathSync.native(process.execPath);
const waitClose = (child: ChildProcess) => new Promise<void>((resolve) => { if (child.exitCode !== null || child.signalCode !== null) resolve(); child.once('close', () => resolve()); });

/** A child of this process whose job the broker holds, ended by its own input's end, so its process object outlives it. */
async function endedButHeld() {
  const key = `held-${randomUUID()}`;
  const child = spawn(NODE, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  const identity = await runtimeJobs.own(key, child.pid!, NODE);
  expect(identity).toMatchObject({ pid: child.pid });
  expect(await inspectWindowsProcess(child.pid!, identity)).toMatchObject({ state: 'same' });
  child.stdin!.end(); await waitClose(child);
  return { key, child, identity: identity! };
}

describe.runIf(process.platform === 'win32')('an ended process something still holds', () => {
  afterAll(() => { runtimeJobs.stop(); });

  it('the broker reads it as gone, or as reused under another creation time, never inaccessible; an end by its identity ends nothing', async () => {
    const { key, child, identity } = await endedButHeld();
    try {
      expect(await inspectWindowsProcess(child.pid!, identity)).toEqual({ state: 'gone' });
      expect(await inspectWindowsProcess(child.pid!)).toEqual({ state: 'gone' });
      expect(await inspectWindowsProcess(child.pid!, { ...identity, createdAt: '1' })).toEqual({ state: 'reused' });
      expect(await inspectWindowsProcess(child.pid!, identity, true)).toEqual({ state: 'gone' });
      // the job's member end by exact identity says the same
      expect(await runtimeJobs.end(key, identity, false)).toBe('gone');
    } finally { runtimeJobs.detach(key); }
  }, 60_000);

  it('the one-shot PowerShell (the fallback when the broker cannot answer) reads it the same way', async () => {
    const { key, child, identity } = await endedButHeld();
    try {
      expect(await inspectOnce(child.pid!, identity, false)).toEqual({ state: 'gone' });
      expect(await inspectOnce(child.pid!, { ...identity, createdAt: '1' }, false)).toEqual({ state: 'reused' });
    } finally { runtimeJobs.detach(key); }
  }, 60_000);

  it('after a restart, a kept record of it is dropped as already ended, not held unproven (the full check\'s failure)', async () => {
    const { key, identity } = await endedButHeld();
    try {
      const dir = tmpDir('aos-identity-kept-'), cwd = path.join(dir, 'work'); fs.mkdirSync(cwd);
      const now = new Date().toISOString();
      const record: KeptProcess = { version: 1, id: randomUUID(), sessionId: 's-old', actionId: 'a-old', generation: 'g-old', provider: 'claude', agent: 'Orion', cwd, commands: ['npm run dev'], keys: ['g-old'], processes: [identity], live: 1, startedAt: now, keptAt: now, checkedAt: now, boot: 'an-earlier-start', state: 'kept' };
      fs.writeFileSync(path.join(dir, 'kept-processes.json'), JSON.stringify({ version: 1, records: [record] }));
      const jobs: KeptJobs = { isAttached: () => false, members: async () => ({ attached: false, members: [] }), endJob: async () => ({ result: 'detached' as const }), detach: () => undefined };
      const kept = new KeptProcesses(dir, 'this-start', jobs, inspectWindowsProcess);
      await kept.reconcileAtBoot();
      expect(kept.list()).toEqual([]);
      expect(kept.holds()).toEqual([]);
      expect(kept.view().recent.map((r) => r.text)).toEqual(['`npm run dev` had already ended (Lattice Aspect started again).']);
    } finally { runtimeJobs.detach(key); }
  }, 60_000);
});

/** A stand-in child: a pid, no process; its exit is told by the test. */
function standIn(pid = 4_000_777) {
  const child = Object.assign(new EventEmitter(), { pid, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null, stdin: { end() {} }, kill() { return true; } });
  const exit = (code = 0) => { child.exitCode = code; child.emit('exit', code, null); };
  const close = (code = 0) => { if (child.exitCode === null) exit(code); child.emit('close', code, null); };
  return { child: child as unknown as ChildProcess, exit, close };
}
const original = runtimeJobs.inspect.bind(runtimeJobs);
const answer = (fn: (pid: number) => Promise<ProcessObservation> | ProcessObservation) => { runtimeJobs.inspect = async (pid: number) => fn(pid); };
const own = (pid: number): OwnedProcessIdentity => ({ pid, createdAt: '133700000000000001', executable: NODE });

describe.runIf(process.platform === 'win32')('identify when the runtime ends around its identity read', () => {
  afterEach(() => { runtimeJobs.inspect = original; });

  it('an answer that it has ended, with Node telling the exit a moment later, is its exit: no identity, no refusal', async () => {
    const s = standIn(), record: OwnedProcessIdentity[] = [];
    answer(() => { setTimeout(() => s.close(0), 50); return { state: 'gone' }; });
    const owned = ownedProcess(s.child);
    await expect(owned.identify((id) => record.push(id))).resolves.toBeUndefined();
    expect(record).toEqual([]);
  });

  it('a read its exit overtook is not taken, even when it says "same": the number may already be another process\'s', async () => {
    const s = standIn(), record: OwnedProcessIdentity[] = [];
    answer((pid) => { s.exit(0); return { state: 'same', identity: own(pid) }; });
    await expect(ownedProcess(s.child).identify((id) => record.push(id))).resolves.toBeUndefined();
    expect(record).toEqual([]);
  });

  it('once Node has told its exit, its number is not read at all', async () => {
    const s = standIn(); let asked = 0;
    answer((pid) => { asked++; return { state: 'same', identity: own(pid) }; });
    const owned = ownedProcess(s.child);
    s.exit(0);
    await owned.identify(() => { throw new Error('nothing is recorded'); });
    expect(asked).toBe(0);
  });

  it('a live runtime whose identity cannot be read still withholds input, at once', async () => {
    const s = standIn();
    answer(() => ({ state: 'inaccessible' }));
    const t0 = Date.now();
    await expect(ownedProcess(s.child).identify(() => undefined)).rejects.toThrow('Exact process creation time and executable could not be persisted; input is withheld.');
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it(`an answer that it has ended whose exit Node never tells withholds input after ${IDENTIFY_EXIT_MS / 1000} s`, async () => {
    const s = standIn();
    answer(() => ({ state: 'gone' }));
    await expect(ownedProcess(s.child).identify(() => undefined)).rejects.toThrow('input is withheld');
  }, IDENTIFY_EXIT_MS + 10_000);

  it('a live runtime read as itself is recorded, as before', async () => {
    const s = standIn(), record: OwnedProcessIdentity[] = [];
    answer((pid) => ({ state: 'same', identity: own(pid) }));
    await ownedProcess(s.child).identify((id) => record.push(id));
    expect(record).toEqual([own(s.child.pid!)]);
  });
});
