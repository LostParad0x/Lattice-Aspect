import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildWindowsCommandLine,
  createProcessHost,
  parseLinuxProcStatStartTicks,
  PosixProcessHost,
  resolveRustBrokerBinaryPath,
  RustWin32BrokerClient,
  type PosixProcessInspector,
  type ProcessHost,
  type VerifiedProcessIdentity,
} from './host.js';

const IS_WIN32 = process.platform === 'win32';
const HAS_RUST_BROKER = IS_WIN32 && !!resolveRustBrokerBinaryPath();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe('ProcessHost POSIX custody & PGID-reuse safety', () => {
  it('parses Linux /proc/<pid>/stat field 22 even when comm contains spaces and parentheses', () => {
    const stat = '4321 (node (worker pool)) S 1 4321 4321 0 -1 4194304 100 0 0 0 10 2 0 0 20 0 4 0 987654321 123456 500 18446744073709551615';
    expect(parseLinuxProcStatStartTicks(stat)).toBe('987654321');
    expect(parseLinuxProcStatStartTicks('malformed')).toBeUndefined();
  });

  it('refuses to signal -pgid when the group leader identity has been reused', async () => {
    const signalled: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let currentCreatedAt = '1000';
    const inspector: PosixProcessInspector = {
      async readIdentity(pid: number): Promise<VerifiedProcessIdentity | undefined> {
        return { pid, createdAtNs: currentCreatedAt, executablePath: '/usr/bin/node', jobHandleId: `pgid:${pid}` };
      },
      signalGroup(pgid, signal) { signalled.push({ pgid, signal }); },
      signalPid() { /* unused */ },
      isAlive() { return true; },
    };
    const host = new PosixProcessHost(inspector);
    // Simulate a tracked group directly via inspect/terminate contract on reused identity.
    const original: VerifiedProcessIdentity = { pid: 99999, createdAtNs: '1000', executablePath: '/usr/bin/node' };
    currentCreatedAt = '2000';
    const obs = await host.terminate(original);
    expect(obs.state).toBe('reused');
    expect(signalled).toEqual([]);
  });
});

describe.skipIf(!HAS_RUST_BROKER)('Win32 Rust custody broker (Decision 5B) & ProcessHost integration', () => {
  const hostsToClose: ProcessHost[] = [];

  afterEach(async () => {
    while (hostsToClose.length > 0) {
      const h = hostsToClose.pop();
      await h?.shutdown().catch(() => undefined);
    }
  });

  it('starts Rust broker with serviceVerified=true, answers ping/inspect, and strips non-allowlisted env vars', async () => {
    const client = new RustWin32BrokerClient();
    hostsToClose.push(client);
    await client.ensureStarted();

    const health = client.health();
    expect(health.backend).toBe('rust-broker-5b');
    expect(health.ready).toBe(true);
    expect(health.serviceVerified).toBe(true);
    expect(health.brokerPid).toBeGreaterThan(0);
    expect(await client.ping()).toBe(true);

    const handle = await client.spawn({
      key: `wp2-env-${Date.now()}`,
      workload: 'turn_managed',
      executablePath: process.execPath,
      args: ['-e', 'console.log(JSON.stringify({ secret: process.env.ANTHROPIC_API_KEY ?? null, kept: process.env.LATTICE_TEST_OK ?? null })); console.error("stderr-ok");'],
      cwd: os.tmpdir(),
      env: { ...process.env, ANTHROPIC_API_KEY: 'sk-test-must-strip' },
      explicitEnvOverrides: { LATTICE_TEST_OK: 'present' },
      stdinMode: 'ignore',
      timeoutMs: 10_000,
    });

    const id = await handle.identity;
    expect(id).toBeDefined();
    expect(id!.pid).toBeGreaterThan(0);

    const exit = await handle.exited;
    expect(exit.code).toBe(0);
    expect(exit.timedOut).toBe(false);
    expect(JSON.parse(exit.stdout.trim())).toEqual({ secret: null, kept: 'present' });
    expect(exit.stderr).toContain('stderr-ok');

    await client.detach(handle.key);
  }, 20_000);

  it('closes WP-0 Gap 6 (C2): detached grandchild survives broker SIGKILL, replacement broker reclaims, and end-job leaves 0 orphans', async () => {
    const client = new RustWin32BrokerClient();
    hostsToClose.push(client);
    await client.ensureStarted();
    const firstBrokerPid = client.brokerPid!;
    expect(firstBrokerPid).toBeGreaterThan(0);

    const key = `wp2-reclaim-${Date.now()}`;
    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const comspec = process.env.COMSPEC || "C:\\\\Windows\\\\System32\\\\cmd.exe";',
      'const gc = spawn(comspec, ["/d", "/c", "ping -n 30 127.0.0.1 >nul"], { detached: true, stdio: "ignore", windowsHide: true });',
      'gc.unref();',
      'process.stdout.write("GRANDCHILD_PID=" + gc.pid + "\\n");',
      'setInterval(() => {}, 1000);',
    ].join(' ');

    const handle = await client.spawn({
      key,
      workload: 'turn_managed',
      executablePath: process.execPath,
      args: ['-e', childScript],
      cwd: os.tmpdir(),
      stdinMode: 'ignore',
      timeoutMs: 25_000,
    });

    const childId = await handle.identity;
    expect(childId).toBeDefined();

    // Wait briefly for the detached cmd.exe grandchild to appear in the job.
    let grandchildPid = 0;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const snap = await client.members(key);
      const gc = snap.members.find((m) => m.pid !== childId!.pid && m.executablePath && path.win32.basename(m.executablePath).toLowerCase() === 'cmd.exe');
      if (gc) {
        grandchildPid = gc.pid;
        break;
      }
      await sleep(100);
    }
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(childId!.pid)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // SIGKILL the live Rust broker process directly.
    client.killBrokerForTesting();
    await sleep(400);

    // Both managed runtime AND detached cmd.exe grandchild MUST survive broker termination.
    expect(isPidAlive(childId!.pid)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Next call spawns a replacement broker and automatically reclaims the service-held handles first.
    const reclaimedSnap = await client.members(key);
    const secondBrokerPid = client.brokerPid!;
    expect(secondBrokerPid).toBeGreaterThan(0);
    expect(secondBrokerPid).not.toBe(firstBrokerPid);
    expect(reclaimedSnap.attached).toBe(true);
    expect(reclaimedSnap.members.some((m) => m.pid === childId!.pid)).toBe(true);
    expect(reclaimedSnap.members.some((m) => m.pid === grandchildPid)).toBe(true);

    // Forced termination via replacement broker kills the entire job tree (0 orphans).
    const ended = await client.terminateTree(key, { adopt: true });
    expect(ended.result).toBe('ended');

    const goneDeadline = Date.now() + 4000;
    while (Date.now() < goneDeadline && (isPidAlive(childId!.pid) || isPidAlive(grandchildPid))) {
      await sleep(50);
    }
    expect(isPidAlive(childId!.pid)).toBe(false);
    expect(isPidAlive(grandchildPid)).toBe(false);
  }, 30_000);

  it('enforces own-command ActiveProcessLimit and reports IOCP limit-hit', async () => {
    const client = new RustWin32BrokerClient();
    hostsToClose.push(client);
    await client.ensureStarted();

    const key = `wp2-cmd-limit-${Date.now()}`;
    const comspec = process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe';
    // cmd.exe stays alive until stdin closes; once attached to the activeProcessLimit=1 job,
    // asking cmd.exe to spawn whoami.exe triggers JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT on the IOCP port.
    const handle = await client.spawn({
      key,
      workload: 'command_bounded',
      policy: { activeProcessLimit: 1 },
      executablePath: comspec,
      args: ['/d', '/q'],
      cwd: os.tmpdir(),
      stdinMode: 'pipe',
      timeoutMs: 10_000,
    });

    await handle.identity;
    handle.writeStdin('whoami.exe\r\nexit\r\n');
    handle.endStdin();

    await handle.exited;
    const hit = await client.limitHit(key);
    expect(hit).toBe('hit');
    await client.terminateTree(key);
  }, 20_000);

  it('closes O1: spawn-probe uses monotonic uptime clock (rejects expired uptime deadline, executes valid probe_oneshot)', async () => {
    const client = new RustWin32BrokerClient();
    hostsToClose.push(client);
    await client.ensureStarted();

    const expiredKey = crypto.randomUUID();
    const expiredDeadline = Math.max(1, Math.floor(os.uptime() * 1000) - 5_000);
    const expiredRes = await client.call('spawn-probe', {
      key: expiredKey,
      app: process.execPath,
      expectedExecutable: process.execPath,
      commandLine: buildWindowsCommandLine(process.execPath, ['-e', 'console.log("never")']),
      envBlock: [],
      cwd: os.tmpdir(),
      pipeName: `\\\\.\\pipe\\lattice-expired-probe-${process.pid}`,
      nonce: crypto.randomBytes(16).toString('hex'),
      hide: true,
      probeDeadlineTicks: expiredDeadline,
      activeProcessLimit: 12,
    });
    expect(expiredRes).toEqual({ result: 'failed', stage: 'probe-deadline', code: -1 });

    const validKey = crypto.randomUUID();
    const probeHandle = await client.spawn({
      key: validKey,
      workload: 'probe_oneshot',
      executablePath: process.execPath,
      args: ['-e', 'console.log("PROBE_OK")'],
      cwd: os.tmpdir(),
      stdinMode: 'ignore',
      timeoutMs: 10_000,
    });
    const probeId = await probeHandle.identity;
    expect(probeId?.pid).toBeGreaterThan(0);
    const probeExit = await probeHandle.exited;
    expect(probeExit.code).toBe(0);
    expect(probeExit.stdout.trim()).toBe('PROBE_OK');
    await client.terminateTree(validKey);
  }, 20_000);

  it('enforces locked owner decision: serviceVerified=false fails closed, falls back to PowerShell startRuntime, and actually runs a managed turn', async () => {
    const host = await createProcessHost({
      backend: 'auto',
      rustBroker: { simulateUnverifiedService: true },
    });
    hostsToClose.push(host);

    const health = host.health();
    expect(health.backend).toBe('powershell-fallback');
    expect(health.unavailableReason).toContain('serviceVerified === false');

    // O3 + A4: Prove the fallback actually executes a managed turn through RuntimeJobs.startRuntime with verified identity.
    const handle = await host.spawn({
      key: `wp2-ps-fb-turn-${Date.now()}`,
      workload: 'turn_managed',
      executablePath: process.execPath,
      args: ['-e', 'console.log("FALLBACK_START_RUNTIME_OK")'],
      cwd: os.tmpdir(),
      stdinMode: 'ignore',
      timeoutMs: 15_000,
    });
    const id = await handle.identity;
    expect(id).toBeDefined();
    expect(id!.pid).toBeGreaterThan(0);
    const res = await handle.exited;
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe('FALLBACK_START_RUNTIME_OK');
    await host.release(handle.key);
  }, 30_000);

  it('falls back cleanly to PowerShell adapter when native broker binary is missing', async () => {
    const host = await createProcessHost({
      backend: 'auto',
      rustBroker: { binaryPath: path.join(os.tmpdir(), 'definitely-missing-lattice-broker.exe') },
    });
    hostsToClose.push(host);

    const health = host.health();
    expect(health.backend).toBe('powershell-fallback');
    expect(health.unavailableReason).toContain('not found');
  }, 25_000);

  it('closes S1: timed-out spawn on a kept broker reports SPAWN_STUCK_UNCONFIRMED and retains handles when terminate or detach fails', async () => {
    const client = new RustWin32BrokerClient({ startTimeoutMs: 500 });
    const internals = client as unknown as {
      broker: unknown;
      readyInfo: { serviceVerified: boolean; brokerPid: number };
      runs: Map<string, { key: string; handles?: [number, number]; identity?: unknown }>;
      attachedKeys: Set<string>;
      ensureStarted: () => Promise<void>;
      call: (op: string, payload?: Record<string, unknown>) => Promise<unknown>;
    };
    internals.broker = { pid: 9999 };
    internals.readyInfo = { serviceVerified: true, brokerPid: 9999 };
    internals.ensureStarted = async () => undefined;

    // Case 1: terminate returns 'refused' after `made` arrived -> must NOT claim terminated & detached, must retain handles.
    internals.call = async (op: string, payload?: Record<string, unknown>) => {
      if (op === 'spawn') {
        const key = String(payload?.key);
        const run = internals.runs.get(key);
        if (run) {
          run.handles = [111, 222];
          run.identity = { pid: 4321, createdAtNs: '100', executablePath: process.execPath };
        }
        throw Object.assign(new Error('Broker spawn timed out'), { code: 'TIMEOUT', endedStuckBroker: false });
      }
      if (op === 'terminate') return { result: 'refused', code: 5 };
      if (op === 'detach') throw new Error('detach should not succeed when terminate refused');
      return { result: 'ok' };
    };

    await expect(client.spawn({
      key: 's1-term-refused',
      workload: 'turn_managed',
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
      stdinMode: 'ignore',
    })).rejects.toMatchObject({ code: 'SPAWN_STUCK_UNCONFIRMED' });
    expect(internals.runs.get('s1-term-refused')?.handles).toEqual([111, 222]);
    expect(internals.attachedKeys.has('s1-term-refused')).toBe(true);

    // Case 2: detach() failure keeps run & handles intact (never drops handles before broker confirmation).
    internals.call = async (op: string) => {
      if (op === 'detach') throw new Error('broker pipe broken');
      return { result: 'ok' };
    };
    const detached = await client.detach('s1-term-refused');
    expect(detached).toBe(false);
    expect(internals.runs.get('s1-term-refused')?.handles).toEqual([111, 222]);
    expect(internals.attachedKeys.has('s1-term-refused')).toBe(true);

    // Case 3: once broker detach succeeds, run and handles are released cleanly.
    internals.call = async (op: string) => {
      if (op === 'detach') return { result: 'detached' };
      return { result: 'ok' };
    };
    expect(await client.detach('s1-term-refused')).toBe(true);
    expect(internals.runs.has('s1-term-refused')).toBe(false);
    expect(internals.attachedKeys.has('s1-term-refused')).toBe(false);

    // T1: terminate returning 'unknown' (e.g., WaitForSingleObject timed out) MUST NOT claim terminated & detached.
    internals.call = async (op: string, payload?: Record<string, unknown>) => {
      if (op === 'spawn') {
        const key = String(payload?.key);
        const run = internals.runs.get(key);
        if (run) {
          run.handles = [333, 444];
          run.identity = { pid: 5432, createdAtNs: '200', executablePath: process.execPath };
        }
        throw Object.assign(new Error('Broker spawn timed out'), { code: 'TIMEOUT', endedStuckBroker: false });
      }
      if (op === 'terminate') return { result: 'unknown', code: 258 };
      return { result: 'detached' };
    };
    await expect(client.spawn({
      key: 't1-term-unknown',
      workload: 'turn_managed',
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
      stdinMode: 'ignore',
    })).rejects.toMatchObject({ code: 'SPAWN_STUCK_UNCONFIRMED', terminateResult: 'unknown' });
    expect(internals.runs.get('t1-term-unknown')?.handles).toEqual([333, 444]);
    expect(await client.detach('t1-term-unknown')).toBe(true);

    // T2: when terminate returns 'cancelled' after `made`, detach omits serviceProcessHandle/serviceJobHandle
    // so run_spawn's pre-resume abort cannot double-close a reused handle in the service.
    let detachPayload: Record<string, unknown> | undefined;
    internals.call = async (op: string, payload?: Record<string, unknown>) => {
      if (op === 'spawn') {
        const key = String(payload?.key);
        const run = internals.runs.get(key);
        if (run) {
          run.handles = [555, 666];
          run.identity = { pid: 6543, createdAtNs: '300', executablePath: process.execPath };
        }
        throw Object.assign(new Error('Broker spawn timed out'), { code: 'TIMEOUT', endedStuckBroker: false });
      }
      if (op === 'terminate') return { result: 'cancelled' };
      if (op === 'detach') {
        detachPayload = payload;
        return { result: 'detached' };
      }
      return { result: 'ok' };
    };
    await expect(client.spawn({
      key: 't2-cancel-no-double-close',
      workload: 'turn_managed',
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
      stdinMode: 'ignore',
    })).rejects.toMatchObject({ code: 'SPAWN_STUCK_ENDED' });
    expect(detachPayload).toEqual({ key: 't2-cancel-no-double-close' });
  });
});
