import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type * as ChildProcesses from 'node:child_process';
// Count every PowerShell this module graph starts, without changing what runs.
const started = vi.hoisted(() => ({ spawn: 0, execFile: 0 }));
vi.mock('node:child_process', async original => {
  const real = await original<typeof ChildProcesses>();
  const powershell = (file: unknown) => /powershell\.exe$/i.test(String(file));
  return { ...real, spawn: ((file: string, ...rest: unknown[]) => { if (powershell(file)) started.spawn++; return (real.spawn as any)(file, ...rest); }) as typeof real.spawn, execFile: ((file: string, ...rest: unknown[]) => { if (powershell(file)) started.execFile++; return (real.execFile as any)(file, ...rest); }) as typeof real.execFile };
});
import { spawn } from 'node:child_process';
import { inspectWindowsProcess } from '../agents/managed/windows-process.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { bounded } from '../lib/process-scope.js';

/**
 * Herdr H1 (2026-11-06): once the service's job broker is running (it starts at boot), process identity checks are
 * answered through it: no PowerShell is started per check, where every managed turn used to start and compile one.
 * One node child (ends on stdin EOF, or is ended by its exact identity below) and the one broker; 40 s limit.
 */
describe.runIf(process.platform === 'win32')('process identity through the warm broker', () => {
  it('starts no PowerShell for identity checks after the broker is up, and keeps the exact-identity rules', async () => {
    expect(await runtimeJobs.warm()).toBe(true);
    const afterBoot = { ...started };
    expect(afterBoot).toEqual({ spawn: 1, execFile: 0 });
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdout.write("ready"); process.stdin.on("end", () => process.exit(0));'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const exited = new Promise<void>(resolve => child.once('close', () => resolve())); child.stderr.resume();
    try {
      await bounded(new Promise<void>((resolve, reject) => { child.once('error', reject); child.stdout.once('data', () => resolve()); }), 5000, 'fixture did not start');
      const t0 = performance.now();
      const observed = await inspectWindowsProcess(child.pid!);
      for (let i = 0; i < 4; i++) expect(await inspectWindowsProcess(child.pid!, observed.identity)).toEqual(observed);
      const perCheck = (performance.now() - t0) / 5;
      console.log(`identity check through the broker: ${perCheck.toFixed(1)} ms each (5 checks)`);
      expect(observed).toMatchObject({ state: 'same', identity: { pid: child.pid, createdAt: expect.stringMatching(/^\d{1,20}$/) } });
      expect(observed.identity!.executable.toLowerCase()).toBe(fs.realpathSync.native(process.execPath).toLowerCase());
      // A different creation time is another process with the same PID: reported, never ended.
      expect((await inspectWindowsProcess(child.pid!, { ...observed.identity!, createdAt: '1' }, true)).state).toBe('reused');
      expect(started).toEqual(afterBoot);
      // Ending needs the exact identity; then the process is gone.
      expect((await inspectWindowsProcess(child.pid!, observed.identity, true)).state).toBe('gone');
      await bounded(exited, 5000, 'fixture did not exit');
      // Ended: gone (its number free, or held by what still has a handle to it: identity-after-exit.test.ts), or reused by
      // another process; inaccessible only if that other process is one this user cannot open (a system process).
      expect((await inspectWindowsProcess(child.pid!, observed.identity)).state).toMatch(/gone|reused|inaccessible/);
      expect(started).toEqual(afterBoot);
    } finally { child.stdin.end(); runtimeJobs.stop(); }
  }, 40_000);
});
