import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { hostChildExited, waitForHostChildExit } from '../runtime-host/host-descriptor.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SupervisedTerminalHostClient } from './terminal-host-client.js';

describe('host shutdown after the IPC reply', () => {
  it('does not wait for a second exit or kill a host that already exited by signal', async () => {
    const client = new SupervisedTerminalHostClient({});
    const hostChild = Object.assign(new EventEmitter(), { exitCode: null, signalCode: 'SIGTERM', killed: false, kill: vi.fn() });
    Object.assign(client, { hostChild });
    const stopped = client.shutdown();
    expect(hostChild.listenerCount('exit')).toBe(0);
    await stopped;
    expect(hostChild.kill).not.toHaveBeenCalled();
  });

  it('waits for actual exit even after a signal was sent, and removes stale listeners at the deadline', async () => {
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, killed: true }) as unknown as ChildProcess;
    vi.useFakeTimers();
    try {
      expect(hostChildExited(child)).toBe(false);
      const timed = waitForHostChildExit(child, 2000);
      expect(child.listenerCount('exit')).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      await timed;
      expect(child.listenerCount('exit')).toBe(0);
      expect(hostChildExited(child)).toBe(false);
      const normal = waitForHostChildExit(child, 2000);
      Object.assign(child, { exitCode: 0 });
      child.emit('exit', 0, null);
      await normal;
      expect(hostChildExited(child)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('lattice-terminal-host (WP-2 supervised PTY host, real native stderr capture, detach/reattach & fallback)', () => {
  const clients: SupervisedTerminalHostClient[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()?.shutdown().catch(() => undefined);
    }
  });

  it('runs a real PTY inside the supervised out-of-process terminal host, survives UI detach/reattach with scrollback, captures real native stderr telemetry (C4), and tears down cleanly without bare-PID kill', async () => {
    const client = new SupervisedTerminalHostClient({
      processHostOptions: { backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid' },
    });
    clients.push(client);
    await client.start();

    const tel = client.getTelemetry();
    expect(tel.backend).toBe('terminal-host');
    expect(tel.custodyMode).toBe(process.platform === 'win32' ? 'win32-job' : 'posix-pgid');
    expect(tel.hostPid).toBeGreaterThan(0);
    expect(tel.hostPid).not.toBe(process.pid);
    expect(tel.attachConsoleErrorCount).toBe(0);

    let output = '';
    const sessionId = `wp2-term-${Date.now()}`;
    const shell = process.platform === 'win32' ? (process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe') : (process.env.SHELL || '/bin/sh');
    const args = process.platform === 'win32' ? ['/d', '/q'] : [];

    const info = await client.openSession({
      sessionId,
      cwd: os.tmpdir(),
      shell,
      args,
      cols: 90,
      rows: 24,
      callbacks: {
        onData: (chunk) => { output += chunk; },
      },
    });
    expect(info.live).toBe(true);
    expect(info.pid).toBeGreaterThan(0);

    await client.resize(sessionId, 110, 32);
    await client.write(sessionId, 'echo LATTICE_PTY_OK_1\r\n');

    const deadline1 = Date.now() + 5000;
    while (Date.now() < deadline1 && !output.includes('LATTICE_PTY_OK_1')) {
      await sleep(50);
    }
    expect(output).toContain('LATTICE_PTY_OK_1');

    // Simulate UI disconnect/detach while shell remains alive inside lattice-terminal-host!
    client.disconnectViewSocket();
    await sleep(150);
    await client.reconnectViewSocket();

    let liveAfterReattach = '';
    const reattached = await client.attach(sessionId, {
      onData: (chunk) => { liveAfterReattach += chunk; },
    });
    expect(reattached.info.live).toBe(true);
    expect(reattached.scrollback).toContain('LATTICE_PTY_OK_1');

    await client.write(sessionId, 'echo LATTICE_PTY_REATTACH_2\r\n');
    const deadline2 = Date.now() + 5000;
    while (Date.now() < deadline2 && !liveAfterReattach.includes('LATTICE_PTY_REATTACH_2')) {
      await sleep(50);
    }
    expect(liveAfterReattach).toContain('LATTICE_PTY_REATTACH_2');

    const ended = await client.endSession(sessionId);
    expect(ended?.live).toBe(false);

    // Wait briefly so any native ConPTY teardown stderr would be captured directly from the child stderr pipe.
    await sleep(300);
    const finalTel = client.getTelemetry();
    expect(finalTel.attachConsoleErrorCount).toBe(0);
  }, 25_000);

  it('falls back deterministically to in-process node-pty when supervised terminal-host startup fails', async () => {
    const client = new SupervisedTerminalHostClient({ simulateHostStartFailure: true });
    clients.push(client);
    await client.start();

    const tel = client.getTelemetry();
    expect(tel.backend).toBe('in-process-fallback');
    expect(tel.custodyMode).toBe('in-process-fallback');
    expect(tel.fallbackReason).toContain('Simulated terminal-host startup failure');

    let output = '';
    const sessionId = `wp2-term-fb-${Date.now()}`;
    const shell = process.platform === 'win32' ? (process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe') : (process.env.SHELL || '/bin/sh');
    await client.openSession({
      sessionId,
      cwd: os.tmpdir(),
      shell,
      args: process.platform === 'win32' ? ['/d', '/q'] : [],
      callbacks: { onData: (d) => { output += d; } },
    });
    await client.write(sessionId, 'echo FALLBACK_PTY_OK\r\n');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !output.includes('FALLBACK_PTY_OK')) {
      await sleep(50);
    }
    expect(output).toContain('FALLBACK_PTY_OK');

    const ended = await client.endSession(sessionId);
    expect(ended?.live).toBe(false);
  }, 20_000);
});
