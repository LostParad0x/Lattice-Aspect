import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { releaseRetainedOpenCodeProbe, retryOpenCodeProbe, runOpenCodeIsolationProbe } from '../agents/managed/opencode-probe-runtime.js';

afterEach(() => { vi.restoreAllMocks(); runtimeJobs.stop(); });

// The stand-in root starts a child that must outlive it, and starts it detached (2026-11-26). Node puts every child it
// spawns without `detached` into a job of its own that ends the child when the parent's handles close, so a root that
// exits right after the spawn takes that child with it: measured, the child was gone at once after the root exited, and
// a detached one was alive a second later. The first test then passed only when the job's member list was read in the
// moment the child was still being ended, and failed when a busy PC read it later ("expected false to be true" on
// runningAfterRoot). Detached leaves the child in the probe's own job (it is not a breakaway), alive until that job ends.

it.skipIf(process.platform !== 'win32')('ends the exact job when the probe root exits ahead of its child', async () => {
  const script = "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', windowsHide: true, detached: true }); child.on('spawn', () => process.exit(0));";
  const start = runtimeJobs.startRuntime.bind(runtimeJobs), end = runtimeJobs.endJob.bind(runtimeJobs);
  let rootExited!: () => void;
  const exit = new Promise<void>(resolve => { rootExited = resolve; });
  const started = vi.spyOn(runtimeJobs, 'startRuntime').mockImplementation((key, request, onExit, ...options) => start(key, request, code => { rootExited(); onExit(code); }, ...options));
  let runningAfterRoot = false;
  const ended = vi.spyOn(runtimeJobs, 'endJob').mockImplementation(async (key, options) => {
    await exit;
    const left = await runtimeJobs.members(key);
    runningAfterRoot = left.attached && left.runtimeAlive === false && left.members.some(member => member.state === 'running');
    return end(key, options);
  });
  const clear = vi.fn(), retain = vi.fn(), retainStage = vi.fn();
  const result = await runOpenCodeIsolationProbe({
    bin: { path: process.execPath, prefixArgs: ['-e', script, '--'], needsShell: false }, launch: os.tmpdir(), cwd: os.tmpdir(), env: {},
    custody: { blocked: () => false, reserve: vi.fn(), clear, retain }, retainStage, onRetainedEnd: async () => {}, validate: vi.fn(),
  }).catch(error => error);
  expect(await started.mock.results[0]?.value, runtimeJobs.unavailable).toMatchObject({ result: 'started' });
  expect(result).toHaveProperty('message', expect.stringMatching(/root exited|disconnected/));
  expect(runningAfterRoot).toBe(true);
  expect(ended).toHaveBeenCalledOnce();
  expect(await ended.mock.results[0]!.value).toMatchObject({ result: 'ended', remaining: 0 });
  expect(clear).toHaveBeenCalledOnce();
  expect(retain).not.toHaveBeenCalled();
  expect(retainStage).not.toHaveBeenCalled();
}, 30_000);

it.skipIf(process.platform !== 'win32')('recovers a lost broker and ends the same probe job after its root exits', async () => {
  const script = "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', windowsHide: true, detached: true }); child.on('spawn', () => process.exit(0));";
  const end = runtimeJobs.endJob.bind(runtimeJobs);
  const ended = vi.spyOn(runtimeJobs, 'endJob').mockImplementationOnce(async key => {
    runtimeJobs.stop();
    return end(key);
  });
  const reserve = vi.fn(), clear = vi.fn(), retain = vi.fn(), retainStage = vi.fn(), stageEnded = vi.fn(async () => {});
  await expect(runOpenCodeIsolationProbe({
    bin: { path: process.execPath, prefixArgs: ['-e', script, '--'], needsShell: false }, launch: os.tmpdir(), cwd: os.tmpdir(), env: {},
    custody: { blocked: () => false, reserve, clear, retain }, retainStage, onRetainedEnd: stageEnded, validate: vi.fn(),
  })).rejects.toThrow(/confirmed stopped/);
  const key = reserve.mock.calls[0]![0] as string;
  expect(retain).toHaveBeenCalledExactlyOnceWith(key);
  expect(retainStage).toHaveBeenCalledOnce();
  expect(clear).not.toHaveBeenCalled();
  expect(stageEnded).not.toHaveBeenCalled();
  await expect(retryOpenCodeProbe(key)).resolves.toMatchObject({ tree: { endedJob: true, atExit: { live: 0 } } });
  expect(ended.mock.calls.map(call => call[0])).toEqual([key, key]);
  await releaseRetainedOpenCodeProbe(key);
  expect(stageEnded).toHaveBeenCalledOnce();
}, 30_000);
