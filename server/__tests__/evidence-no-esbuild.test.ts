import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { writerRootEvidence } from '../lib/evidence.js';

// esbuild started off the main thread inherits the pipes of a main-thread Git call that is starting, which then waits out
// its 15 s limit with Git long finished (measured, docs/tools/CAPABILITIES.md, "The esbuild lead, measured").
describe.runIf(process.platform === 'win32')('the evidence worker', () => {
  it('boots from source without starting esbuild in this process', async () => {
    await expect(writerRootEvidence(process.cwd(), { timeoutMs: 10_000 })).resolves.toBeDefined();
    const children = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${process.pid}' | ForEach-Object { $_.Name }`], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    expect(children).not.toMatch(/esbuild/i);
  });
});
