import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JsonRpcProcess } from '../agents/managed/json-rpc.js';
import { isSystemConsoleHost, OPEN_CODE_PROBE_PROCESS_LIMIT, RuntimeJobs } from '../agents/managed/runtime-job.js';
import { isStartedChild } from '../agents/managed/runtime-starter.js';
import { bounded } from '../lib/process-scope.js';
import { inspectProbeEvidence } from '../agents/managed/opencode-probe-access.js';
import { addOpenCodeProbeSandboxFixture } from '../agents/managed/opencode-probe-sandbox.js';
import { allocateOpenCodeProbeStage, sweepOpenCodeProbeStages } from '../agents/managed/opencode-probe-stage.js';

// The stand-in starts a short-lived child, tries explicit breakaway, then attempts a bounded group of direct children.
// Successful children stay alive long enough to inspect the job and self-expire if interrupted.
const STAND_IN = String.raw`
const { spawn, spawnSync } = require('node:child_process');
const short = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true, timeout: 12000 });
if (short.status !== 0) throw new Error('The short-lived child did not run: ' + (short.error ? short.error.code : short.status));
const attempt = spawnSync(process.argv[2], [process.execPath], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 12000, encoding: 'utf8' });
console.log(JSON.stringify({ status: attempt.status, pid: Number(attempt.stdout), error: attempt.error ? attempt.error.code : null, signal: attempt.signal ?? null }));
process.stdin.once('data', () => {
  const attempts = Array.from({ length: Number(process.argv[3]) }, () => new Promise(resolve => {
    try {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', windowsHide: true });
      child.once('spawn', () => resolve({ pid: child.pid }));
      child.once('error', error => resolve({ error: error.code }));
      child.unref();
    } catch (error) { resolve({ error: error.code }); }
  }));
  Promise.all(attempts).then(results => console.log(JSON.stringify(results)));
});
setTimeout(() => process.exit(0), 35000).unref();
`;

const BREAKAWAY = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Breakaway {
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFO { public int cb; public IntPtr reserved, desktop, title; public int x, y, xs, ys, xc, yc, fill, flags; public short show, reservedSize; public IntPtr data, input, output, error; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, IntPtr cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static int Main(string[] args) {
    if (args.Length > 0 && args[0] == "--warm") return 0;
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si); PROCESS_INFORMATION pi;
    if (!CreateProcessW(args[0], new StringBuilder("\"" + args[0] + "\" -e \"setTimeout(()=>{},7000)\""), IntPtr.Zero, IntPtr.Zero, false, 0x01000000 | 0x08000000, IntPtr.Zero, IntPtr.Zero, ref si, out pi)) return Marshal.GetLastWin32Error();
    CloseHandle(pi.thread); CloseHandle(pi.process); Console.WriteLine(pi.pid);
    return 0;
  }
}`;

describe.runIf(process.platform === 'win32')('OpenCode probe-only Windows job', () => {
  let dir: string, helper: string;
  afterEach(() => vi.unstubAllEnvs());
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-probe-job-'));
    helper = path.join(dir, 'breakaway.exe');
    const source = path.join(dir, 'breakaway.cs'), windows = process.env.SystemRoot ?? 'C:\\Windows';
    fs.writeFileSync(source, BREAKAWAY);
    execFileSync(path.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:AOS_PROBE_CS)) -OutputAssembly $env:AOS_PROBE_EXE -OutputType ConsoleApplication'],
    { env: { SystemRoot: windows, TEMP: dir, TMP: dir, AOS_PROBE_CS: source, AOS_PROBE_EXE: helper }, windowsHide: true, timeout: 20_000 });
    // Absorb one-time unsigned .NET image scan + CLR cold start before per-test bounded timers begin.
    execFileSync(helper, ['--warm'], { windowsHide: true, timeout: 15_000 });
  }, 35_000);

  it.each([true, false])('counts the root and enforces the process cap only for a probe (%s)', async probe => {
    vi.stubEnv('AOS_OPENCODE_PROBE_MEASURE', '1');
    const limit = OPEN_CODE_PROBE_PROCESS_LIMIT;
    // The fixture makes room for a measured cap change while bounding the load even if a future cap is much higher.
    expect(limit).toBeGreaterThanOrEqual(2 * 6); // Two slots per workload process at the largest recorded native sample.
    expect(limit).toBeLessThanOrEqual(16);
    const attemptsWanted = probe ? limit : Math.max(8, limit);
    const jobs = new RuntimeJobs();
    const entry = path.join(dir, 'stand-in.cjs');
    fs.writeFileSync(entry, STAND_IN);
    const executable = fs.realpathSync.native(process.execPath), generation = randomUUID();
    let rpc: JsonRpcProcess | undefined;
    let closed: Promise<void> | undefined;
    const bindProbeBroker = vi.fn();
    try {
      // Warm the Windows job starter before the stand-in's bounded report window begins.
      expect(await jobs.warm()).toBe(true);
      rpc = new JsonRpcProcess({ path: executable, prefixArgs: [entry, helper, String(attemptsWanted)], needsShell: false }, dir, [], {}, generation, undefined,
        { jobs, runtime: 'opencode', ...(probe ? { openCodeProbe: true, bindProbeBroker } : {}) });
      const child = rpc.child;
      if (!isStartedChild(child)) throw new Error('Expected the real Windows job starter');
      closed = new Promise(resolve => { child.once('close', () => resolve()); });
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const report = async () => {
        const line = await bounded(lines.next(), 20_000, 'The Node stand-in did not report its child spawn attempts');
        if (line.done) throw new Error('Node stand-in stdout closed before reporting');
        return JSON.parse(line.value);
      };
      const breakaway = await report() as { status: number | null; pid: number; error: string | null; signal: string | null };
      if (probe && breakaway.status === 5) expect(breakaway.pid).toBe(0);
      else {
        expect(breakaway.error).toBeNull();
        expect(breakaway.signal).toBeNull();
        expect(breakaway.status).toBe(0);
        expect(breakaway.pid).toBeGreaterThan(0);
        const member = (await jobs.members(generation)).members.find(entry => entry.pid === breakaway.pid);
        if (probe) {
          // Under nested jobs Windows can ignore an explicit breakaway request and create a member of the same job.
          if (!member?.executable) throw new Error('Explicit breakaway escaped the probe job');
          expect(await jobs.end(generation, { ...member, executable: member.executable }, false)).toBe('gone');
        } else expect(member).toBeUndefined();
      }
      child.stdin.write('go\n');
      const attempts = await report() as { pid?: number; error?: string }[];
      expect(attempts).toHaveLength(attemptsWanted);
      expect(attempts.filter(attempt => attempt.error)).toHaveLength(probe ? 1 : 0);
      const pids = attempts.flatMap(attempt => attempt.pid === undefined ? [] : [attempt.pid]);
      expect(pids).toHaveLength(attemptsWanted - (probe ? 1 : 0));
      expect(child.killOnClose).toBe(probe);
      expect(jobs.isAttached(generation)).toBe(true);
      const snapshot = await jobs.members(generation);
      const runtimes = snapshot.members.filter(member => !isSystemConsoleHost(member.executable));
      expect(runtimes.map(member => member.pid).sort()).toEqual([child.pid, ...pids].sort());
      if (probe) {
        expect(bindProbeBroker).toHaveBeenCalledExactlyOnceWith({ pid: expect.any(Number), createdAt: expect.stringMatching(/^\d{17,20}$/) });
        const broker = bindProbeBroker.mock.calls[0]![0];
        const creator = { pid: process.pid, createdAt: '1' }; // deliberately reused identity standing in for the old service
        const [live, unknown, active] = (await inspectProbeEvidence([
          { creator, broker, generation },
          { creator: { ...creator, createdAt: null }, broker, generation },
          { creator, broker: { ...broker, createdAt: '1' }, generation },
        ])).rows;
        expect(live).toEqual({ creator: 'gone', broker: 'live' });
        expect(unknown).toEqual({ creator: 'unknown' });
        expect(active).toEqual({ creator: 'gone', broker: 'gone', job: 'active' });
      }
      const ended = await jobs.endJob(generation);
      expect(ended).toMatchObject({ result: 'ended', remaining: 0 });
      if (probe) {
        expect(ended.measurement).toMatchObject({ rootPid: child.pid, rootAtPeak: true, descendantsAtPeak: limit - 1, peakActive: limit, finalActive: 0, limit, failedSamples: 0 });
        expect(ended.measurement!.kernelPeakActive).toBeGreaterThanOrEqual(limit);
        expect(ended.measurement!.total).toBeGreaterThan(limit); // The already exited child still counts in lifetime accounting.
        expect(ended.measurement!.samples).toBeGreaterThanOrEqual(3);
        expect(ended.measurement!.samples).toBeLessThanOrEqual(123);
      } else expect(ended.measurement).toBeUndefined();
      if (probe) {
        const broker = bindProbeBroker.mock.calls[0]![0];
        const creator = { pid: process.pid, createdAt: '1' };
        expect((await inspectProbeEvidence([{ creator, broker: { ...broker, createdAt: '1' }, generation }])).rows)
          .toEqual([{ creator: 'gone', broker: 'gone', job: 'empty' }]);
      } else expect(bindProbeBroker).not.toHaveBeenCalled();
    } finally {
      if (jobs.isAttached(generation)) {
        await jobs.endJob(generation);
        if (closed) await bounded(closed, 3_000, 'Node stand-in transport did not close').catch(() => undefined);
        jobs.detach(generation);
      }
      if (rpc && isStartedChild(rpc.child)) rpc.child.disconnectOpenCodeProbe();
      await rpc?.close().catch(() => undefined);
      jobs.stop();
    }
  }, 45_000);

  it('does not send a queued spawn after the probe deadline', async () => {
    const jobs = new RuntimeJobs();
    try {
      expect(await jobs.warm()).toBe(true);
      let ready!: () => void;
      const gate = new Promise<boolean>(resolve => { ready = () => resolve(true); });
      const start = vi.spyOn(jobs as unknown as { start(): Promise<boolean> }, 'start').mockReturnValue(gate);
      const asked = vi.fn();
      const launch = jobs.startRuntime(randomUUID(), { app: '', expected: '', cmd: '', env: [], cwd: '', pipe: '', nonce: '', hide: true, openCodeProbe: true },
        () => {}, { asked, openCodeProbeDeadline: performance.now() + 20 });
      await new Promise(resolve => setTimeout(resolve, 50));
      ready();
      await expect(launch).resolves.toMatchObject({ result: 'failed', probeEmpty: true });
      expect(asked).not.toHaveBeenCalled();
      start.mockRestore();
    } finally { jobs.stop(); }
  }, 40_000);

  it('refuses before dispatch if the exact broker identity could not be recorded durably', async () => {
    const jobs = new RuntimeJobs();
    try {
      const asked = vi.fn();
      const bindProbeBroker = vi.fn(() => { throw new Error('Fixture could not record the broker'); });
      const launch = jobs.startRuntime(randomUUID(), { app: '', expected: '', cmd: '', env: [], cwd: '', pipe: '', nonce: '', hide: true, openCodeProbe: true },
        () => {}, { asked, bindProbeBroker, openCodeProbeDeadline: performance.now() + 20_000 });
      await expect(launch).resolves.toMatchObject({ result: 'failed', probeEmpty: true });
      expect(bindProbeBroker).toHaveBeenCalledExactlyOnceWith({ pid: expect.any(Number), createdAt: expect.stringMatching(/^\d{17,20}$/) });
      expect(asked).not.toHaveBeenCalled();
    } finally { jobs.stop(); }
  }, 30_000);

  it.each(['empty', 'absent'] as const)('recovers a same-boot stage after the exact named Windows job is %s', async job => {
    const jobs = new RuntimeJobs(), generation = randomUUID();
    const entry = path.join(dir, 'recovery.cjs');
    fs.writeFileSync(entry, 'setTimeout(() => {}, 20000)');
    addOpenCodeProbeSandboxFixture(entry);
    const bin = { path: process.execPath, prefixArgs: [entry], needsShell: false };
    const allocate = () => allocateOpenCodeProbeStage(dir, { standIn: true }, bin, { id: 'agent-fixture', name: 'Recovery fixture' });
    const stage = await allocate();
    stage.quarantine(generation);
    let rpc: JsonRpcProcess | undefined;
    let observed: Parameters<typeof inspectProbeEvidence>[0];
    try {
      rpc = new JsonRpcProcess(bin, dir, [], {}, generation, undefined, {
        jobs, runtime: 'opencode', openCodeProbe: true, bindProbeBroker: broker => stage.bindBroker(generation, broker),
      });
      const child = rpc.child;
      if (!isStartedChild(child)) throw new Error('Expected the real Windows starter');
      await expect(child.openCodeProbeStart).resolves.toMatchObject({ result: 'started' });
      const file = path.join(os.tmpdir(), 'Lattice Aspect', 'OpenCode probe ledger', 'stages.sqlite');
      const db = new DatabaseSync(file);
      try {
        const row = db.prepare('SELECT owner_pid, owner_created, broker_pid, broker_created FROM stages WHERE id = ?').get(stage.id)!;
        expect(row).toMatchObject({ owner_pid: process.pid, owner_created: expect.stringMatching(/^\d{17,20}$/), broker_pid: expect.any(Number), broker_created: expect.stringMatching(/^\d{17,20}$/) });
        // The recorded creator and starter are simulated stale identities. The named Windows job is real.
        db.prepare('UPDATE stages SET owner_created = ?, broker_created = ? WHERE id = ?').run('1', '1', stage.id);
        observed = [{ creator: { pid: process.pid, createdAt: '1' }, broker: { pid: Number(row.broker_pid), createdAt: '1' }, generation }];
      } finally { db.close(); }
      await expect(allocate()).rejects.toThrow(/Recovery fixture.*earlier run of the app/);
      expect(fs.existsSync(stage.root)).toBe(true);
      expect(await jobs.endJob(generation, { openCodeProbe: { recover: false, beforeDeadline: () => true } })).toMatchObject({ result: 'ended', remaining: 0 });
      if (job === 'absent') jobs.detach(generation);
      await vi.waitFor(async () => {
        expect((await inspectProbeEvidence(observed)).rows).toEqual([{ creator: 'gone', broker: 'gone', job }]);
      }, { timeout: 5_000 });
      await sweepOpenCodeProbeStages();
      expect(fs.existsSync(stage.root)).toBe(false);
      const fresh = await allocate();
      await fresh.dispose();
    } finally {
      if (jobs.isAttached(generation)) { await jobs.endJob(generation); jobs.detach(generation); }
      if (rpc && isStartedChild(rpc.child)) rpc.child.disconnectOpenCodeProbe();
      await rpc?.close().catch(() => undefined);
      jobs.stop();
    }
  }, 40_000);
});
