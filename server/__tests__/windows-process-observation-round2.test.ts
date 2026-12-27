import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { inspectWindowsProcess } from '../agents/managed/windows-process.js';
import { bounded } from '../lib/process-scope.js';

describe('round 2 Windows process identity, observation only', () => {
  it('reads a task-owned cooperative child creation time and image without terminating it', async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdout.write("ready"); process.stdin.on("end", () => process.exit(0));'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const exited = new Promise<void>(resolve => child.once('close', () => resolve())); child.stderr.resume();
    try {
      await bounded(new Promise<void>((resolve, reject) => { child.once('error', reject); child.stdout.once('data', () => resolve()); }), 5000, 'cooperative fixture did not start');
      const observed = await inspectWindowsProcess(child.pid!); expect(observed.state).toBe('same'); expect(observed.identity?.pid).toBe(child.pid); expect(observed.identity?.createdAt).toMatch(/^\d{1,20}$/); expect(observed.identity?.executable.toLowerCase()).toBe(fs.realpathSync.native(process.execPath).toLowerCase()); // Windows reports the image behind a symlinked node (nvm's C:\nvm4w\nodejs since 2026-11-04)
      const again = await inspectWindowsProcess(child.pid!, observed.identity); expect(again).toEqual(observed);
    } finally { child.stdin.end(); await bounded(exited, 5000, 'cooperative fixture did not exit'); }
  }, 40_000);
});
