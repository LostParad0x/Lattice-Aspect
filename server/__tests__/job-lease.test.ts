import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { call, testApp, tmpDir, waitFor } from './helpers.js';
import { StandIns } from './stand-in-ends.js';
import { leaseReporter } from '../system/leases.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import { JOB_CLASSES, LEASE_ENV, LeaseError, acquire, cancelWaiter, leasesDir, pidAlive, releaseStale, status } from '../../scripts/job-lease.mjs';

/**
 * The heavy-job lease (upgrade plan 1.1, 2026-11-10): scripts/job-lease.mjs and its command line, scripts/job.mjs.
 * Every lease here is in a folder of the test's own, never ~/.agentic-os/leases. The processes it starts are short
 * stand-ins, never a test suite: each ends by itself within half a minute and is ended by its PID if a test leaves it.
 */
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MODULE = path.join(repo, 'scripts', 'job-lease.mjs'), JOB = path.join(repo, 'scripts', 'job.mjs');
const read = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf8');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Every line of a lease folder's log, oldest first. */
const logOf = (dir: string): any[] => fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
/** Short times, so a test waits milliseconds where a real holder waits seconds. */
const fast = (dir: string) => ({ dir, pollMs: 20, heartbeatMs: 50, staleAfterMs: 1000, command: 'a test', cwd: repo });

/** A stand-in holder: takes a lease, says so on stdout (one JSON line each), and releases when told or after a time. */
const STAND_IN = `
import fs from 'node:fs';
import path from 'node:path';
const { acquire, releaseOnSignals } = await import(process.env.LEASE_MODULE);
const [cls, label, mode = 'manual', waitMs = '15000'] = process.argv.slice(2);
const backstop = setTimeout(() => process.exit(9), 30000);
const out = (o) => process.stdout.write(JSON.stringify({ pid: process.pid, ...o }) + '\\n');
let lease;
try {
  lease = await acquire({ class: cls, label, command: 'stand-in ' + mode, waitMs: Number(waitMs), pollMs: 30, heartbeatMs: 100, staleAfterMs: 3000,
    onWait: (w) => out({ event: 'waiting', holders: w.holders.map((h) => h.pid), ahead: w.ahead.map((a) => a.pid), text: w.text }) });
} catch (error) {
  out({ event: 'refused', code: error.code, message: error.message, holders: error.holders, ahead: error.ahead });
  clearTimeout(backstop);
  process.exitCode = error.code === 'TIMEOUT' ? 75 : 1;
}
if (lease) {
  releaseOnSignals(lease);
  const flags = process.env.FLAG_DIR, flag = flags && path.join(flags, 'in-' + process.pid);
  let inside = 0;
  if (flag) { fs.writeFileSync(flag, ''); inside = fs.readdirSync(flags).length; }
  out({ event: 'granted', id: lease.id, at: Date.now(), inside, waitedFor: lease.waitedFor.map((h) => h.pid), tookOver: lease.tookOver });
  const leave = () => { if (flag) fs.rmSync(flag, { force: true }); out({ event: 'releasing', at: Date.now() }); out({ event: 'released', mine: lease.release() }); clearTimeout(backstop); process.stdin.destroy(); };
  if (mode.startsWith('hold:')) setTimeout(leave, Number(mode.slice(5)));
  else {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      for (const line of chunk.split('\\n').map((l) => l.trim())) {
        if (line === 'release') leave();
        else if (line === 'interrupt') process.emit('SIGINT');
        else if (line === 'fail') throw new Error('the stand-in failed while it held the lease');
      }
    });
  }
}
`;

interface Run { child: ChildProcess; pid: number; events: any[]; next(event: string, ms?: number): Promise<any>; send(line: string): void; done: Promise<number | null>; err(): string; out(): string }
const started: Run[] = [];
// ended at the end only by their exact identity (stand-in-ends.ts; open fault 2, 2026-11-23)
const commandPids = new StandIns();
let scripts: string | undefined;
const script = (name: string, source: string) => { scripts ??= tmpDir('aos-lease-scripts-'); const file = path.join(scripts, name); fs.writeFileSync(file, source); return file; };
/** The environment of a started process: the test's lease folder, and no lease it could count itself inside. */
const envFor = (dir: string, extra: Record<string, string> = {}) => { const env: Record<string, string | undefined> = { ...process.env, AOS_LEASES_DIR: dir, LEASE_MODULE: pathToFileURL(MODULE).href, ...extra }; delete env[LEASE_ENV]; return env; };

function start(file: string, args: string[], dir: string, extra: Record<string, string> = {}): Run {
  const child = spawn(process.execPath, [file, ...args], { cwd: repo, env: envFor(dir, extra), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const events: any[] = [], taken = new Set<any>();
  let buffer = '', out = '', err = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    out += chunk; buffer += chunk;
    const lines = buffer.split('\n'); buffer = lines.pop() ?? '';
    for (const line of lines) { try { events.push(JSON.parse(line)); } catch { /* a command's own output */ } }
  });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { err += chunk; });
  child.stdin!.on('error', () => undefined);
  const done = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  // every process a test starts has a time limit of its own
  const limit = setTimeout(() => child.kill(), 40_000);
  void done.then(() => clearTimeout(limit));
  const run: Run = {
    child, pid: child.pid!, events, done, err: () => err, out: () => out,
    next: (event, ms = 15_000) => waitFor(() => { const found = events.find((e) => e.event === event && !taken.has(e)); if (found) taken.add(found); return found; }, ms),
    send: (line) => { child.stdin!.write(`${line}\n`); },
  };
  started.push(run);
  return run;
}
const standIn = (dir: string, cls: string, label: string, mode = 'manual', waitMs = 15_000, extra: Record<string, string> = {}) => start(script('stand-in.mjs', STAND_IN), [cls, label, mode, String(waitMs)], dir, extra);
const job = (dir: string, args: string[]) => start(JOB, args, dir);
/** A command line for job.mjs run: node and a script of the test's own, each in quotes. */
const command = (name: string, source: string) => `"${process.execPath}" "${script(name, source)}"`;
const pidFrom = (file: string) => waitFor(() => { try { const pid = Number(fs.readFileSync(file, 'utf8')); return pid > 0 ? pid : undefined; } catch { return undefined; } });

afterEach(async () => {
  for (const run of started.splice(0)) { if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill(); await run.done; }
  await commandPids.endAll();
});

describe('job classes and where leases are kept', () => {
  it('has one table: exclusive is one at a time and alone, light is several at once and not alone', () => {
    expect(Object.keys(JOB_CLASSES)).toEqual(['exclusive', 'light']);
    expect(JOB_CLASSES.exclusive).toMatchObject({ limit: 1, alone: true });
    expect(JOB_CLASSES.light.alone).toBe(false);
    expect(JOB_CLASSES.light.limit).toBeGreaterThan(1);
    for (const c of Object.values(JOB_CLASSES) as Array<{ about: string }>) expect(c.about.length).toBeGreaterThan(20);
    expect(Object.isFrozen(JOB_CLASSES) && Object.isFrozen(JOB_CLASSES.exclusive)).toBe(true);
  });

  it('keeps leases under the user’s .agentic-os folder, never under AppData, unless AOS_LEASES_DIR names an absolute folder', () => {
    expect(leasesDir({})).toBe(path.join(os.homedir(), '.agentic-os', 'leases'));
    expect(leasesDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' })).not.toMatch(/AppData/i);
    const named = path.join(os.tmpdir(), 'somewhere');
    expect(leasesDir({ AOS_LEASES_DIR: named })).toBe(named);
    expect(() => leasesDir({ AOS_LEASES_DIR: 'relative/folder' })).toThrow(/absolute/);
    // the test run's own setting (temp-sandbox.ts): no test file reads the real folder by default
    expect(leasesDir()).toBe(path.join(os.tmpdir(), 'leases'));
  });

  it('reads a folder that does not exist as empty, and makes nothing', () => {
    const dir = path.join(tmpDir('aos-lease-'), 'never-made');
    const s = status({ dir });
    expect(s).toMatchObject({ dir, leases: [], waiters: [], recent: [] });
    expect(s.classes.map((c: any) => [c.name, c.limit, c.held])).toEqual([['exclusive', 1, 0], ['light', JOB_CLASSES.light.limit, 0]]);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe('taking and releasing a lease', () => {
  it('lets light jobs run side by side up to their limit, and keeps an exclusive job and them apart', async () => {
    const dir = tmpDir('aos-lease-'), o = fast(dir);
    const lights = [];
    for (let i = 0; i < JOB_CLASSES.light.limit; i++) lights.push(await acquire({ ...o, class: 'light', label: `light ${i + 1}`, waitMs: 0 }));
    expect(status({ dir }).classes[1]).toMatchObject({ name: 'light', held: JOB_CLASSES.light.limit });

    const over = await acquire({ ...o, class: 'light', label: 'one too many', waitMs: 0 }).catch((e: unknown) => e);
    expect(over).toBeInstanceOf(LeaseError);
    expect(over).toMatchObject({ code: 'TIMEOUT' });
    expect(over.holders.map((h: any) => h.label).sort()).toEqual(lights.map((_, i) => `light ${i + 1}`));

    const heldOut = await acquire({ ...o, class: 'exclusive', label: 'a full suite', waitMs: 0 }).catch((e: unknown) => e);
    expect(heldOut).toMatchObject({ code: 'TIMEOUT' });
    expect(heldOut.holders).toHaveLength(JOB_CLASSES.light.limit);

    // a release works once, and only on the releaser's own lease
    expect(lights[0].release()).toBe(true);
    expect(lights[0].release()).toBe(false);
    for (const l of lights.slice(1)) expect(l.release()).toBe(true);

    const suite = await acquire({ ...o, class: 'exclusive', label: 'a full suite', waitMs: 0 });
    const light = await acquire({ ...o, class: 'light', label: 'a quick check', waitMs: 0 }).catch((e: unknown) => e);
    expect(light).toMatchObject({ code: 'TIMEOUT' });
    // who holds it: PID, class and label, the command, the folder, since when
    expect(light.message).toContain(`PID ${process.pid} (exclusive, a full suite): \`a test\` in ${repo}, for `);
    expect(light.holders[0]).toMatchObject({ class: 'exclusive', pid: process.pid, label: 'a full suite', command: 'a test', cwd: repo, state: 'held' });
    expect(Date.parse(light.holders[0].began)).toBeGreaterThan(Date.now() - 10_000);
    const second = await acquire({ ...o, class: 'exclusive', label: 'another suite', waitMs: 0 }).catch((e: unknown) => e);
    expect(second).toMatchObject({ code: 'TIMEOUT' });
    expect(suite.release()).toBe(true);
    expect(status({ dir }).leases).toEqual([]);
    const events = logOf(dir).map((e) => e.event);
    expect(events.filter((e) => e === 'granted')).toHaveLength(JOB_CLASSES.light.limit + 1);
    expect(events.filter((e) => e === 'released')).toHaveLength(JOB_CLASSES.light.limit + 1);
    expect(events.filter((e) => e === 'timed-out')).toHaveLength(4);
  });

  it('keeps the last readable identity of each blocker when its lease becomes unreadable just before release', async () => {
    const dir = tmpDir('aos-lease-'), o = fast(dir);
    const one = await acquire({ ...o, class: 'light', label: 'first', heartbeat: false });
    const two = await acquire({ ...o, class: 'light', label: 'second', heartbeat: false });
    const observations: Array<Array<{ id: string; pid: number | null }>> = [];
    try {
      const lease = await acquire({ ...o, class: 'exclusive', label: 'waiting', waitMs: 3000,
        onWait: ({ holders }: { holders: Array<{ id: string; pid: number | null }> }) => {
          observations.push(holders);
          if (observations.length === 1) {
            // Force a second poll with a different blocker list. Only the
            // receipt should remember the identity from the previous poll.
            fs.writeFileSync(one.file, '{');
            two.release();
          } else {
            one.release();
          }
        },
      });
      try {
        expect(observations.map(holders => holders.length)).toEqual([2, 1]);
        expect(observations[1]).toMatchObject([{ id: one.id, pid: null }]);
        expect(lease.waitedFor).toHaveLength(2);
        expect(lease.waitedFor).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: one.id, pid: process.pid, label: 'first', command: 'a test', cwd: repo }),
          expect.objectContaining({ id: two.id, pid: process.pid, label: 'second' }),
        ]));
        expect(lease.tookOver).toEqual([]);
      } finally { lease.release(); }
    } finally { one.release(); two.release(); }
  });

  it('makes a waiter wait, shows it in the queue, and gives it the lease on release, saying who it waited for', async () => {
    const dir = tmpDir('aos-lease-'), o = fast(dir);
    const holder = await acquire({ ...o, class: 'exclusive', label: 'the holder' });
    const told: any[] = [];
    const pending = acquire({ ...o, class: 'exclusive', label: 'the waiter', onWait: (w: any) => told.push(w) });
    await waitFor(() => status({ dir }).waiters.length === 1 || undefined);
    expect(status({ dir }).waiters[0]).toMatchObject({ class: 'exclusive', label: 'the waiter', pid: process.pid, command: 'a test', cwd: repo, position: 1 });
    expect(told[0].text).toContain(`Held by PID ${process.pid} (exclusive, the holder)`);
    expect(holder.release()).toBe(true);
    const lease = await pending;
    expect(lease.inherited).toBe(false);
    expect(lease.waitedFor.map((h: any) => h.label)).toEqual(['the holder']);
    expect(lease.waitedMs).toBeGreaterThan(0);
    expect(status({ dir })).toMatchObject({ waiters: [], leases: [{ label: 'the waiter', state: 'held' }] });
    lease.release();
  });

  it('serves the queue first come, first served: a quick check that arrives after a waiting suite does not go ahead of it', async () => {
    const dir = tmpDir('aos-lease-'), o = fast(dir), order: string[] = [];
    const running = await acquire({ ...o, class: 'light', label: 'a check that runs' });
    const suite = acquire({ ...o, class: 'exclusive', label: 'the suite' }).then((l: any) => { order.push('suite'); return l; });
    await waitFor(() => status({ dir }).waiters.length === 1 || undefined);
    const told: any[] = [];
    const later = acquire({ ...o, class: 'light', label: 'a later check', onWait: (w: any) => told.push(w) }).then((l: any) => { order.push('later check'); return l; });
    await waitFor(() => told.length || undefined);
    // a light slot is free, but the suite asked first
    expect(told[0].holders).toEqual([]);
    expect(told[0].ahead.map((w: any) => w.label)).toEqual(['the suite']);
    await pause(150);
    expect(order).toEqual([]);
    running.release();
    const suiteLease = await suite;
    await pause(150);
    expect(order).toEqual(['suite']);
    suiteLease.release();
    (await later).release();
    expect(order).toEqual(['suite', 'later check']);
  });

  it('cancels a waiter by its signal or by its id, without touching the holder', async () => {
    const dir = tmpDir('aos-lease-'), o = fast(dir);
    const holder = await acquire({ ...o, class: 'exclusive', label: 'the holder' });
    const stop = new AbortController();
    const first = acquire({ ...o, class: 'light', label: 'first waiter', signal: stop.signal }).catch((e: unknown) => e);
    await waitFor(() => status({ dir }).waiters.length === 1 || undefined);
    stop.abort();
    expect(await first).toMatchObject({ code: 'CANCELLED' });
    expect(status({ dir }).waiters).toEqual([]);

    const second = acquire({ ...o, class: 'light', label: 'second waiter' }).catch((e: unknown) => e);
    await waitFor(() => status({ dir }).waiters.length === 1 || undefined);
    const id: string = status({ dir }).waiters[0].id;
    expect(cancelWaiter('short', { dir })).toMatchObject({ cancelled: false });
    expect(cancelWaiter(id.slice(0, 8), { dir })).toMatchObject({ cancelled: true, waiter: { label: 'second waiter', pid: process.pid } });
    const refused = await second;
    expect(refused).toMatchObject({ code: 'CANCELLED' });
    expect(refused.message).toContain('job.mjs cancel');
    expect(status({ dir })).toMatchObject({ waiters: [], leases: [{ label: 'the holder', state: 'held' }] });
    expect(logOf(dir).map((e) => e.event).filter((e) => e.startsWith('cancel'))).toEqual(['cancelled', 'cancel-requested', 'cancelled']);
    // nothing is left behind in the queue or among the requests
    expect(fs.readdirSync(path.join(dir, 'waiting'))).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'cancel'))).toEqual([]);
    holder.release();
  });

  it('counts a job started inside a lease as part of it, and refuses one that would wait for itself', async () => {
    const dir = tmpDir('aos-lease-'), o = fast(dir);
    const outer = await acquire({ ...o, class: 'exclusive', label: 'outer' });
    for (const cls of ['light', 'exclusive']) {
      const inner = await acquire({ ...o, class: cls, label: 'inner', env: { [LEASE_ENV]: outer.id }, waitMs: 0 });
      expect(inner).toMatchObject({ inherited: true, id: outer.id });
      // the inner job's release is not the holder's
      expect(inner.release()).toBe(false);
    }
    expect(status({ dir }).leases).toHaveLength(1);
    outer.release();

    const light = await acquire({ ...o, class: 'light', label: 'a light job' });
    expect(await acquire({ ...o, class: 'light', label: 'inner', env: { [LEASE_ENV]: light.id }, waitMs: 0 })).toMatchObject({ inherited: true });
    const nested = await acquire({ ...o, class: 'exclusive', label: 'inner', env: { [LEASE_ENV]: light.id }, waitMs: 60_000 }).catch((e: unknown) => e);
    expect(nested).toMatchObject({ code: 'NESTED' });
    expect(nested.message).toContain('wait for itself');
    light.release();
    // an id that names no held lease is nothing to be inside
    const fresh = await acquire({ ...o, class: 'exclusive', label: 'by itself', env: { [LEASE_ENV]: light.id }, waitMs: 0 });
    expect(fresh.inherited).toBe(false);
    fresh.release();
  });

  it('keeps a label and a command as one plain line each, and says when a holder is past the limit it gave itself', async () => {
    const dir = tmpDir('aos-lease-');
    const lease = await acquire({ ...fast(dir), class: 'light', label: 'two\nlines\u001b[31m in red', command: 'a  command\twith\r\nbreaks', limitMs: 10 });
    await pause(40);
    const view = status({ dir }).leases[0];
    expect(view).toMatchObject({ label: 'two lines [31m in red', command: 'a command with breaks', state: 'held', limitMs: 10, note: 'over its own time limit of 0 s' });
    // past its own limit it still holds: its process is there and beating
    expect(await acquire({ ...fast(dir), class: 'exclusive', label: 'another', waitMs: 0 }).catch((e: unknown) => e)).toMatchObject({ code: 'TIMEOUT' });
    expect(lease.release()).toBe(true);
  });

  it('refuses an unknown class, and a folder it cannot write, before anything is started', async () => {
    const dir = tmpDir('aos-lease-');
    expect(await acquire({ ...fast(dir), class: 'heavy' }).catch((e: unknown) => e)).toMatchObject({ code: 'BAD_REQUEST' });
    const file = path.join(dir, 'a-file');
    fs.writeFileSync(file, 'not a folder');
    const refused = await acquire({ ...fast(path.join(file, 'leases')), class: 'light' }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'UNAVAILABLE' });
    expect(refused.message).toContain('nothing was started');
  });
});

describe('the heartbeat, and what a crash leaves', () => {
  it('beats from a thread of its own, so a holder whose main thread is busy still beats', async () => {
    const dir = tmpDir('aos-lease-');
    const lease = await acquire({ ...fast(dir), class: 'exclusive', label: 'busy holder' });
    const before = fs.statSync(lease.file).mtimeMs;
    // the main thread does nothing but wait here, as it does inside spawnSync
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
    expect(fs.statSync(lease.file).mtimeMs).toBeGreaterThan(before + 100);
    expect(lease.lost).toBe(false);
    lease.release();
  });

  it('takes over a lease whose holder is there but silent past its limit, only after the second look, and records it', async () => {
    const dir = tmpDir('aos-lease-'), o = fast(dir);
    const silent = await acquire({ ...o, class: 'exclusive', label: 'a silent holder', heartbeat: false });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(silent.file, old, old);
    expect(status({ dir }).leases[0]).toMatchObject({ label: 'a silent holder', state: 'silent' });
    expect(status({ dir }).leases[0].note).toMatch(/^no heartbeat for 6\d s \(its limit is 1 s\)$/);

    const began = Date.now();
    const taker = await acquire({ ...o, class: 'exclusive', label: 'the taker', waitMs: 10_000 });
    // two of the holder's heartbeats (2 x 50 ms) with the same old beat before it is taken over
    expect(Date.now() - began).toBeGreaterThanOrEqual(90);
    expect(taker.tookOver).toHaveLength(1);
    expect(taker.tookOver[0]).toMatchObject({ id: silent.id, class: 'exclusive', pid: process.pid, label: 'a silent holder', command: 'a test', cwd: repo });
    expect(taker.tookOver[0].reason).toMatch(/no heartbeat for/);
    const s = status({ dir });
    expect(s.leases).toHaveLength(1);
    expect(s.leases[0]).toMatchObject({ label: 'the taker', state: 'held', tookOver: [{ label: 'a silent holder' }] });
    expect(logOf(dir).filter((e) => e.event === 'recovered')).toEqual([expect.objectContaining({ id: silent.id, label: 'a silent holder', by: { pid: process.pid, label: 'the taker' } })]);
    expect(s.recent.some((e: any) => e.event === 'recovered')).toBe(true);
    // the old holder learns it lost the lease, and its release cannot remove the taker's
    expect(silent.lost).toBe(true);
    expect(silent.release()).toBe(false);
    expect(status({ dir }).leases).toHaveLength(1);
    expect(taker.release()).toBe(true);
  });

  it('leaves a holder alone when its heartbeat only looked old once (after a sleep, or a clock change) and a beat follows', async () => {
    const dir = tmpDir('aos-lease-'), o = fast(dir);
    const holder = await acquire({ ...o, class: 'exclusive', label: 'a live holder', heartbeat: false });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(holder.file, old, old);
    let looks = 0;
    // the holder's next beat arrives right after the taker's first look
    const refused = await acquire({ ...o, class: 'exclusive', label: 'the taker', waitMs: 500, onWait: () => { looks++; fs.utimesSync(holder.file, new Date(), new Date()); } }).catch((e: unknown) => e);
    expect(looks).toBeGreaterThan(0);
    expect(refused).toMatchObject({ code: 'TIMEOUT' });
    expect(refused.holders[0]).toMatchObject({ label: 'a live holder' });
    expect(holder.lost).toBe(false);
    expect(logOf(dir).some((e) => e.event === 'recovered' || e.event === 'lost')).toBe(false);
    expect(holder.release()).toBe(true);
  });

  it('recovers the lease of a holder that was killed: the next taker gets it and the takeover is recorded', async () => {
    const dir = tmpDir('aos-lease-');
    const holder = standIn(dir, 'exclusive', 'a holder that dies');
    await holder.next('granted');
    holder.child.kill();
    await holder.done;
    // nothing released it: the file is still there, and reads as held by nobody
    expect(status({ dir }).leases[0]).toMatchObject({ pid: holder.pid, label: 'a holder that dies', state: 'gone' });
    const taker = await acquire({ ...fast(dir), class: 'exclusive', label: 'the next job', waitMs: 10_000 });
    expect(taker.tookOver[0]).toMatchObject({ pid: holder.pid, label: 'a holder that dies', reason: `its process (PID ${holder.pid}) is gone` });
    expect(taker.waitedMs).toBeLessThan(5000);
    const events = logOf(dir);
    expect(events.filter((e) => e.event === 'recovered')).toEqual([expect.objectContaining({ pid: holder.pid, label: 'a holder that dies', by: { pid: process.pid, label: 'the next job' } })]);
    expect(events.some((e) => e.event === 'released' && e.pid === holder.pid)).toBe(false);
    taker.release();
    expect(status({ dir }).leases).toEqual([]);
  }, 30_000);

  it('release --stale clears what the dead left, leases and places in the queue, and leaves the living alone', async () => {
    const dir = tmpDir('aos-lease-');
    const mine = await acquire({ ...fast(dir), class: 'light', label: 'still running' });
    const dead = standIn(dir, 'light', 'a light job that dies');
    await dead.next('granted');
    const waiter = standIn(dir, 'exclusive', 'a waiter that dies');
    await waiter.next('waiting');
    dead.child.kill(); waiter.child.kill();
    await Promise.all([dead.done, waiter.done]);
    const r = await releaseStale({ dir });
    expect(r.released.map((t: any) => [t.pid, t.label, t.reason])).toEqual([[dead.pid, 'a light job that dies', `its process (PID ${dead.pid}) is gone`]]);
    expect(r.kept.map((l: any) => l.label)).toEqual(['still running']);
    expect(r.waitersRemoved).toBe(1);
    expect(status({ dir })).toMatchObject({ waiters: [], leases: [{ label: 'still running', state: 'held' }] });
    expect((await releaseStale({ dir })).released).toEqual([]);
    mine.release();
  }, 30_000);
});

describe('two processes and more', () => {
  it('gives the exclusive lease to one of two that race for it; the other waits, then gets it on release', async () => {
    const dir = tmpDir('aos-lease-');
    const pair = [standIn(dir, 'exclusive', 'racer one'), standIn(dir, 'exclusive', 'racer two')];
    const first = await waitFor(() => pair.find((r) => r.events.some((e) => e.event === 'granted')));
    const second = pair.find((r) => r !== first)!;
    const waiting = await second.next('waiting');
    expect(waiting.holders).toEqual([first.pid]);
    expect(waiting.text).toContain(`Held by PID ${first.pid} (exclusive, ${first === pair[0] ? 'racer one' : 'racer two'}): \`stand-in manual\` in ${repo}`);
    await pause(300);
    expect(second.events.some((e) => e.event === 'granted')).toBe(false);
    expect(status({ dir }).leases.map((l: any) => l.pid)).toEqual([first.pid]);
    first.send('release');
    expect(await first.next('released')).toMatchObject({ mine: true });
    const got = await second.next('granted');
    expect(got.waitedFor).toEqual([first.pid]);
    second.send('release');
    expect(await Promise.all(pair.map((r) => r.done))).toEqual([0, 0]);
    expect(status({ dir })).toMatchObject({ leases: [], waiters: [] });
  }, 40_000);

  it('never has two holders of the exclusive lease among four that ask at once', async () => {
    const dir = tmpDir('aos-lease-'), flags = tmpDir('aos-lease-flags-');
    const runs = [1, 2, 3, 4].map((n) => standIn(dir, 'exclusive', `racer ${n}`, 'hold:120', 20_000, { FLAG_DIR: flags }));
    expect(await Promise.all(runs.map((r) => r.done))).toEqual([0, 0, 0, 0]);
    const turns = (await Promise.all(runs.map(async (r) => ({ granted: await r.next('granted'), releasing: await r.next('releasing') })))).sort((a, b) => a.granted.at - b.granted.at);
    // each found itself alone inside, and each was let in only once the one before had begun to leave
    expect(turns.map((t) => t.granted.inside)).toEqual([1, 1, 1, 1]);
    for (let i = 1; i < turns.length; i++) expect(turns[i]!.granted.at).toBeGreaterThanOrEqual(turns[i - 1]!.releasing.at);
    for (const r of runs) expect((await r.next('released')).mine).toBe(true);
    expect(status({ dir })).toMatchObject({ leases: [], waiters: [] });
  }, 40_000);

  it('runs a light job beside another light job, holds an exclusive job out until both are done, and never passes the light limit', async () => {
    const dir = tmpDir('aos-lease-');
    const one = standIn(dir, 'light', 'light one'), two = standIn(dir, 'light', 'light two');
    await Promise.all([one.next('granted'), two.next('granted')]);
    expect(status({ dir }).leases.map((l: any) => l.pid).sort()).toEqual([one.pid, two.pid].sort());
    const suite = standIn(dir, 'exclusive', 'the suite');
    expect((await suite.next('waiting')).holders.sort()).toEqual([one.pid, two.pid].sort());
    one.send('release');
    await one.done;
    await pause(250);
    expect(suite.events.some((e) => e.event === 'granted')).toBe(false);
    two.send('release');
    expect((await suite.next('granted')).waitedFor.sort()).toEqual([one.pid, two.pid].sort());
    // and a light job is held out by the exclusive one
    const late = standIn(dir, 'light', 'a late light job', 'manual', 400);
    expect(await late.next('refused')).toMatchObject({ code: 'TIMEOUT', holders: [{ pid: suite.pid, class: 'exclusive', label: 'the suite' }] });
    expect(await late.done).toBe(75);
    suite.send('release');
    await suite.done;

    const flags = tmpDir('aos-lease-flags-');
    const many = [1, 2, 3, 4, 5].map((n) => standIn(dir, 'light', `light ${n}`, 'hold:200', 20_000, { FLAG_DIR: flags }));
    expect(await Promise.all(many.map((r) => r.done))).toEqual([0, 0, 0, 0, 0]);
    // next() waits for the event: a process can end before its last output has been read here
    for (const r of many) expect((await r.next('granted')).inside).toBeLessThanOrEqual(JOB_CLASSES.light.limit);
    expect(status({ dir })).toMatchObject({ leases: [], waiters: [] });
  }, 60_000);

  it('gives up waiting after its stated time and says who holds the lease', async () => {
    const dir = tmpDir('aos-lease-');
    const holder = standIn(dir, 'exclusive', 'a long suite');
    await holder.next('granted');
    const waiter = standIn(dir, 'exclusive', 'an impatient job', 'manual', 500);
    const refused = await waiter.next('refused');
    expect(refused.code).toBe('TIMEOUT');
    expect(refused.message).toMatch(/^Gave up after \d+ s waiting for the exclusive lease\. It is held by PID /);
    expect(refused.message).toContain(`PID ${holder.pid} (exclusive, a long suite): \`stand-in manual\` in ${repo}, for `);
    expect(refused.holders).toEqual([expect.objectContaining({ pid: holder.pid, label: 'a long suite', command: 'stand-in manual', cwd: repo, class: 'exclusive' })]);
    expect(await waiter.done).toBe(75);
    // the one that gave up is out of the queue; the holder still holds
    expect(status({ dir })).toMatchObject({ waiters: [], leases: [{ pid: holder.pid }] });
    expect(logOf(dir).find((e) => e.event === 'timed-out')).toMatchObject({ pid: waiter.pid, label: 'an impatient job', holders: [holder.pid] });
    holder.send('release');
    await holder.done;
  }, 30_000);

  it('releases on failure and on interrupt, by the holder itself, with nothing left for a takeover', async () => {
    const dir = tmpDir('aos-lease-');
    const failing = standIn(dir, 'exclusive', 'a job that fails');
    await failing.next('granted');
    failing.send('fail');
    expect(await failing.done).not.toBe(0);
    expect(failing.err()).toContain('the stand-in failed while it held the lease');
    expect(status({ dir }).leases).toEqual([]);

    const interrupted = standIn(dir, 'exclusive', 'a job that is interrupted');
    expect((await interrupted.next('granted')).tookOver).toEqual([]);
    // Ctrl+C: a real SIGINT where the system can send one to a child; on Windows the same signal raised inside the process
    if (process.platform === 'win32') interrupted.send('interrupt'); else interrupted.child.kill('SIGINT');
    expect(await interrupted.done).toBe(130);
    expect(status({ dir }).leases).toEqual([]);
    const events = logOf(dir);
    expect(events.filter((e) => e.event === 'released').map((e) => e.pid)).toEqual([failing.pid, interrupted.pid]);
    expect(events.some((e) => e.event === 'recovered')).toBe(false);
  }, 30_000);
});

describe('node scripts/job.mjs', () => {
  it('runs a command under the lease, hands it the lease’s id, ends with its code and releases, on success and on failure', async () => {
    const dir = tmpDir('aos-lease-');
    const ok = job(dir, ['run', '--class', 'light', '--label', 'a quick check', '--minutes', '1', '--', command('ok.mjs', `console.log('inside=' + process.env.${LEASE_ENV});`)]);
    expect(await ok.done).toBe(0);
    expect(ok.out()).toMatch(/inside=[0-9a-f-]{36}/);
    expect(ok.err()).toContain('[job] Lease taken: light.');
    expect(ok.err()).toMatch(/\[job\] Finished with code 0 after \d+ s; the lease is released\./);

    const failing = job(dir, ['run', '--class', 'exclusive', '--label', 'a failing job', '--', command('fail.mjs', 'process.exit(3);')]);
    expect(await failing.done).toBe(3);
    expect(failing.err()).toMatch(/Finished with code 3 after \d+ s; the lease is released\./);
    const s = status({ dir });
    expect(s.leases).toEqual([]);
    expect(logOf(dir).map((e) => `${e.event} ${e.class} ${e.label}`)).toEqual(['granted light a quick check', 'released light a quick check', 'granted exclusive a failing job', 'released exclusive a failing job']);
  }, 40_000);

  it('ends a command that runs over its time limit, and what it started, and releases', async () => {
    const dir = tmpDir('aos-lease-'), pidFile = path.join(tmpDir('aos-lease-pid-'), 'pid');
    const sleeper = command('sleeper.mjs', `import fs from 'node:fs'; fs.writeFileSync(process.env.PID_FILE, String(process.pid)); setTimeout(() => {}, 25000);`);
    const run = start(JOB, ['run', '--class', 'exclusive', '--label', 'a job that hangs', '--minutes', '0.08', '--', sleeper], dir, { PID_FILE: pidFile });
    const pid = await pidFrom(pidFile);
    commandPids.push(pid);
    expect(await run.done).toBe(124);
    expect(run.err()).toContain('Over its time limit of 0.08 min: ending the command.');
    expect(run.err()).toMatch(/Ended \(time limit\) after \d+ s; the lease is released\./);
    await waitFor(() => !pidAlive(pid) || undefined, 10_000);
    expect(status({ dir }).leases).toEqual([]);
  }, 40_000);

  it('leaves no command running when the wrapper itself is killed, and the next taker recovers its lease', async () => {
    const dir = tmpDir('aos-lease-'), pidFile = path.join(tmpDir('aos-lease-pid-'), 'pid');
    const sleeper = command('sleeper.mjs', `import fs from 'node:fs'; fs.writeFileSync(process.env.PID_FILE, String(process.pid)); setTimeout(() => {}, 25000);`);
    const run = start(JOB, ['run', '--class', 'exclusive', '--label', 'a wrapper that is killed', '--minutes', '1', '--', sleeper], dir, { PID_FILE: pidFile });
    const pid = await pidFrom(pidFile);
    commandPids.push(pid);
    expect(pidAlive(pid)).toBe(true);
    run.child.kill();
    await run.done;
    // the guard saw the wrapper's pipe close and ended the command
    await waitFor(() => !pidAlive(pid) || undefined, 10_000);
    expect(status({ dir }).leases[0]).toMatchObject({ pid: run.pid, label: 'a wrapper that is killed', state: 'gone' });
    const next = await acquire({ ...fast(dir), class: 'exclusive', label: 'the next job', waitMs: 10_000 });
    expect(next.tookOver[0]).toMatchObject({ pid: run.pid, label: 'a wrapper that is killed' });
    next.release();
  }, 40_000);

  it('waits its turn saying who holds the lease, then says who it waited for; with --wait 0 it refuses at once', async () => {
    const dir = tmpDir('aos-lease-');
    const holder = standIn(dir, 'exclusive', 'a full check');
    await holder.next('granted');
    const refused = job(dir, ['run', '--class', 'light', '--label', 'no patience', '--wait', '0', '--', command('ok.mjs', `console.log('ran');`)]);
    expect(await refused.done).toBe(75);
    expect(refused.err()).toContain(`[job] Not started. Could not take the light lease. It is held by PID ${holder.pid} (exclusive, a full check)`);
    expect(refused.out()).not.toContain('ran');

    const waiting = job(dir, ['run', '--class', 'light', '--label', 'a patient check', '--', command('ok.mjs', `console.log('ran');`)]);
    await waitFor(() => waiting.err().includes(`[job] Waiting for the light lease. Held by PID ${holder.pid} (exclusive, a full check)`) || undefined);
    expect(status({ dir }).waiters[0]).toMatchObject({ class: 'light', label: 'a patient check', pid: waiting.pid });
    expect(waiting.out()).not.toContain('ran');
    holder.send('release');
    expect(await waiting.done).toBe(0);
    expect(waiting.out()).toContain('ran');
    expect(waiting.err()).toMatch(new RegExp(`\\[job\\] Lease taken: light, after \\d+ s waiting for PID ${holder.pid} \\(exclusive, a full check\\)`));
  }, 40_000);

  it('status lists holders and waiters and changes nothing; release clears only what is stale; a bad call is refused', async () => {
    const dir = tmpDir('aos-lease-');
    const holder = standIn(dir, 'light', 'a light holder');
    await holder.next('granted');
    const text = job(dir, ['status']);
    expect(await text.done).toBe(0);
    expect(text.out()).toContain(`Heavy-job leases in ${dir}`);
    expect(text.out()).toContain(`exclusive: 0 of 1 held · light: 1 of ${JOB_CLASSES.light.limit} held`);
    expect(text.out()).toContain(`PID ${holder.pid} (light, a light holder): \`stand-in manual\` in ${repo}, for `);
    const json = job(dir, ['status', '--json']);
    expect(await json.done).toBe(0);
    expect(JSON.parse(json.out())).toMatchObject({ dir, leases: [{ pid: holder.pid, class: 'light', state: 'held' }], waiters: [] });

    const sweep = job(dir, ['release', '--stale']);
    expect(await sweep.done).toBe(0);
    expect(sweep.out()).toContain('No lease was stale.');
    expect(sweep.out()).toContain(`PID ${holder.pid} (light, a light holder)`);
    // a held lease cannot be released from the command line
    const force = job(dir, ['release']);
    expect(await force.done).toBe(2);
    expect(status({ dir }).leases).toHaveLength(1);

    holder.child.kill();
    await holder.done;
    const cleared = job(dir, ['release', '--stale']);
    expect(await cleared.done).toBe(0);
    expect(cleared.out()).toContain('Released 1 lease nobody held:');
    expect(cleared.out()).toContain(`PID ${holder.pid} (light, a light holder): \`stand-in manual\`: its process (PID ${holder.pid}) is gone`);
    expect(status({ dir }).leases).toEqual([]);

    const bad = job(dir, ['run', '--class', 'heavy', '--', 'node -v']);
    expect(await bad.done).toBe(2);
    expect(bad.err()).toContain('Usage:');
    const none = job(dir, ['run', '--class', 'light']);
    expect(await none.done).toBe(2);
  }, 60_000);
});

// "the checks, the install and the house rules use it" is in house-rules.test.ts, which always runs (review of 2026-11-11).

describe('System reads the leases, and only reads them', () => {
  it('reports holders and waiters through the lease module itself', async () => {
    const dir = tmpDir('aos-lease-'), o = fast(dir);
    const report = leaseReporter(repo, dir);
    const holder = await acquire({ ...o, class: 'exclusive', label: 'a full check' });
    const waiter = acquire({ ...o, class: 'light', label: 'a quick check' });
    await waitFor(() => status({ dir }).waiters.length === 1 || undefined);
    const before = fs.readdirSync(dir, { recursive: true }).sort();
    const r = await report();
    expect(r).toMatchObject({
      available: true, dir, leases: [{ class: 'exclusive', pid: process.pid, label: 'a full check', command: 'a test', cwd: repo, state: 'held' }],
      waiters: [{ class: 'light', label: 'a quick check', position: 1 }], classes: [{ name: 'exclusive', limit: 1, alone: true, held: 1 }, { name: 'light', alone: false, held: 0 }],
    });
    // reading changed no file
    expect(fs.readdirSync(dir, { recursive: true }).sort()).toEqual(before);
    holder.release();
    (await waiter).release();
  });

  it('answers "not available" with the reason when a copy of the app has no lease module', async () => {
    const r = await leaseReporter(tmpDir('aos-no-scripts-'))();
    expect(r.available).toBe(false);
    expect(r).toMatchObject({ reason: 'The heavy-job leases cannot be read: this copy of Lattice Aspect has no scripts/job-lease.mjs.' });
  });

  it('has one route, a GET; nothing in the app takes, releases or cancels a lease', async () => {
    const t = testApp();
    const r = await call(t.app, 'GET', '/api/system/leases');
    expect(r.status).toBe(200);
    expect(typeof r.json.available).toBe('boolean');
    for (const method of ['POST', 'PUT', 'DELETE']) expect((await call(t.app, method, '/api/system/leases', {})).status).toBeGreaterThanOrEqual(400);
    const routes = read('server/spatial/routes.ts'), reader = read('server/system/leases.ts');
    expect(routes.match(/'\/system\/leases'/g)).toHaveLength(1);
    expect(routes).toContain(`api.get('/system/leases', wrap(() => leases()));`);
    // the reader calls the module's status() and nothing that writes
    expect(reader).toContain('.status(');
    expect(reader).not.toMatch(/\b(acquire|releaseStale|cancelWaiter|holdForScript|unlinkSync|writeFileSync|appendFileSync|renameSync|mkdirSync)\b/);
  });
});
