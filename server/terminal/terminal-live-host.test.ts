import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FileService } from '../files/service.js';
import { TERMINAL_LIMITS, TerminalManager, type TerminalServerMessage } from './manager.js';
import { resolveNodeHostExecutable, resolveTerminalHostEntry, SupervisedTerminalHostClient } from './terminal-host-client.js';
import { createProcessHost, sanitizeSpawnEnv, type ProcessHost } from '../process/host.js';
import {
  HOST_DESCRIPTOR_VERSION,
  inspectProcessIdentity,
  resolveCurrentHostBuildId,
  terminalHostDescriptorPath,
  writeHostDescriptor,
} from '../runtime-host/host-descriptor.js';
import { buildTerminalShellEnv, TERMINAL_HOST_PROTOCOL_VERSION } from './terminal-host-protocol.js';

const windows = process.platform === 'win32';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(fn: () => T | undefined, ms = 15_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const val = fn();
    if (val !== undefined) return val;
    if (Date.now() >= deadline) throw new Error(`Timed out after ${ms}ms waiting for ${label}.`);
    await sleep(40);
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitPidGone(pid: number, ms = 12_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await sleep(60);
  }
  return !isPidAlive(pid);
}

function makeScopedFiles(projectDir: string): FileService {
  return {
    resolve(root: string, rel: string) {
      return {
        root: { id: root, kind: 'project', label: 'LiveHostTest', path: projectDir },
        abs: rel ? path.join(projectDir, rel) : projectDir,
        rel: rel || '',
      };
    },
  } as unknown as FileService;
}

describe.runIf(windows)('CP-3.1 TerminalManager + SupervisedTerminalHostClient live PTY validation', () => {
  const managers: TerminalManager[] = [];
  const hosts: SupervisedTerminalHostClient[] = [];
  const tempDirs: string[] = [];
  let savedAppData: string | undefined;

  beforeEach(() => {
    savedAppData = process.env.APPDATA;
    const isolatedAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-a1-appdata-'));
    tempDirs.push(isolatedAppData);
    process.env.APPDATA = isolatedAppData;
  });

  function makeWorkspace(prefix: string): { dataDir: string; projectDir: string; files: FileService } {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(base);
    const dataDir = path.join(base, 'data');
    const projectDir = path.join(base, 'project');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    return { dataDir, projectDir, files: makeScopedFiles(projectDir) };
  }

  async function startLiveHost(extra: ConstructorParameters<typeof SupervisedTerminalHostClient>[0] = {}): Promise<SupervisedTerminalHostClient> {
    const host = new SupervisedTerminalHostClient({
      processHostOptions: { backend: 'rust-broker-5b' },
      ...extra,
    });
    hosts.push(host);
    await host.start();
    return host;
  }

  afterEach(async () => {
    if (savedAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = savedAppData;
    while (managers.length > 0) {
      await managers.pop()?.stopAll().catch(() => undefined);
    }
    while (hosts.length > 0) {
      await hosts.pop()?.shutdown().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }, 45_000);

  it('routes live PTY create, input/output streaming, resize, and confirmed teardown with strictly sanitized hostRoutingSummary', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-live-');
    const host = await startLiveHost();
    const telBefore = host.getTelemetry();
    expect(telBefore.backend).toBe('terminal-host');
    expect(telBefore.custodyMode).toBe('win32-job');
    expect(telBefore.hostPid).toBeGreaterThan(0);
    expect(telBefore.hostPid).not.toBe(process.pid);

    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
    managers.push(manager);

    const initialSummary = manager.hostRoutingSummary();
    expect(initialSummary).toEqual({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });
    expect(Object.keys(initialSummary).sort()).toEqual([
      'active',
      'existingSessionsFailedOnCrash',
      'hostCrashCount',
      'liveSessionCount',
      'newSessionsFallbackActive',
      'routing',
    ]);
    const summaryJson = JSON.stringify(initialSummary);
    expect(summaryJson).not.toContain('hostPid');
    expect(summaryJson).not.toContain('\\\\.\\pipe\\');
    expect(summaryJson).not.toContain('nativeStderrTail');
    expect(summaryJson).not.toContain('authToken');

    const rec = await manager.create({ root: 'project:live', path: '', cols: 90, rows: 24 });
    expect(rec.live).toBe(true);
    expect(rec.pid).toBeGreaterThan(0);
    expect(isPidAlive(rec.pid!)).toBe(true);
    expect(manager.hostRoutingSummary()).toEqual({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 1,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });

    const seen: TerminalServerMessage[] = [];
    let output = '';
    manager.attach(rec.id, {
      id: 'view-1',
      send: (msg) => {
        seen.push(msg);
        if (msg.t === 'out') output += msg.d;
      },
    });
    expect(seen[0]).toMatchObject({ t: 'init', controller: true });

    manager.resize(rec.id, 'view-1', 116, 34);
    await sleep(150);
    manager.input(rec.id, 'view-1', "Write-Output ('A1_LIVE_OK_' + $Host.UI.RawUI.WindowSize.Width)\r");

    await waitFor(() => (output.includes('A1_LIVE_OK_116') ? true : undefined), 20_000, 'live host resize + echo');

    manager.end(rec.id);
    await waitFor(() => seen.find((m) => m.t === 'exit'), 15_000, 'exit message on end');
    expect(manager.get(rec.id)).toMatchObject({ live: false, endedReason: 'ended' });
    await waitFor(
      () => (manager.hostRoutingSummary().lastNativeExitObserved === true ? true : undefined),
      10_000,
      'lastNativeExitObserved recorded from hosted end RPC',
    );
    expect(manager.hostRoutingSummary()).toEqual({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
      lastNativeExitObserved: true,
    });
    expect(await waitPidGone(rec.pid!)).toBe(true);

    await sleep(250);
    expect(host.getTelemetry().attachConsoleErrorCount).toBe(0);
  }, 45_000);

  it('preserves scrollback replay (init) and live shell continuity across UI reload (detach + reattach) and controller handoff', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-reload-');
    const host = await startLiveHost();
    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
    managers.push(manager);

    const rec = await manager.create({ root: 'project:reload', path: '', cols: 100, rows: 30 });
    let tab1Out = '';
    manager.attach(rec.id, {
      id: 'tab-1',
      send: (msg) => {
        if (msg.t === 'out') tab1Out += msg.d;
      },
    });

    manager.input(rec.id, 'tab-1', "Write-Output 'RELOAD_BEFORE_1'\r");
    await waitFor(() => (tab1Out.includes('RELOAD_BEFORE_1') ? true : undefined), 20_000, 'pre-reload output');

    // Queue output that arrives while zero UI views are attached, then detach tab-1 (simulating browser reload).
    manager.input(rec.id, 'tab-1', "Start-Sleep -Milliseconds 150; Write-Output 'RELOAD_WHILE_DETACHED_2'\r");
    manager.detach(rec.id, 'tab-1');
    await sleep(600);

    // Reattach as a fresh UI view tab-2 and verify scrollback replay arrives in the init frame.
    const tab2Msgs: TerminalServerMessage[] = [];
    let tab2Out = '';
    manager.attach(rec.id, {
      id: 'tab-2',
      send: (msg) => {
        tab2Msgs.push(msg);
        if (msg.t === 'out') tab2Out += msg.d;
      },
    });
    const initFrame = tab2Msgs[0] as Extract<TerminalServerMessage, { t: 'init' }>;
    expect(initFrame.t).toBe('init');
    expect(initFrame.controller).toBe(true);
    expect(initFrame.record.live).toBe(true);
    expect(initFrame.scrollback).toContain('RELOAD_BEFORE_1');
    // Wait in case the delayed echo finished slightly after reattach.
    await waitFor(() => ((initFrame.scrollback + tab2Out).includes('RELOAD_WHILE_DETACHED_2') ? true : undefined), 15_000, 'mid-reload output');

    // Attach a second view tab-3 and verify controller handoff via focus().
    const tab3Msgs: TerminalServerMessage[] = [];
    let tab3Out = '';
    manager.attach(rec.id, {
      id: 'tab-3',
      send: (msg) => {
        tab3Msgs.push(msg);
        if (msg.t === 'out') tab3Out += msg.d;
      },
    });
    expect(tab3Msgs[0]).toMatchObject({ t: 'init', controller: false });
    manager.focus(rec.id, 'tab-3');
    expect(tab2Msgs.some((m) => m.t === 'control' && m.controller === false)).toBe(true);
    expect(tab3Msgs.some((m) => m.t === 'control' && m.controller === true)).toBe(true);

    // Confirm live shell continuity after reload.
    manager.input(rec.id, 'tab-3', "Write-Output 'RELOAD_AFTER_3'\r");
    await waitFor(() => (tab2Out.includes('RELOAD_AFTER_3') && tab3Out.includes('RELOAD_AFTER_3') ? true : undefined), 20_000, 'post-reload live output');

    await manager.stopAll();
    expect(manager.hostRoutingSummary().liveSessionCount).toBe(0);
    expect(await waitPidGone(rec.pid!)).toBe(true);
  }, 50_000);

  it('enforces 4 MiB backpressure on a live host-backed session and triggers a fresh init repaint on drain', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-bp-');
    const host = await startLiveHost();
    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
    managers.push(manager);

    const rec = await manager.create({ root: 'project:bp', path: '', cols: 100, rows: 30 });

    let held = 0;
    let maxHeld = 0;
    let drained = false;
    let slowOutBytes = 0;
    let fastOutBytes = 0;
    let fastText = '';
    const slowMsgs: TerminalServerMessage[] = [];
    const msgBytes = (msg: TerminalServerMessage) => JSON.stringify(msg).length;

    manager.attach(rec.id, {
      id: 'slow',
      send: (msg) => {
        slowMsgs.push(msg);
        if (msg.t === 'out') slowOutBytes += msg.d.length;
        if (!drained) {
          held += msgBytes(msg);
          maxHeld = Math.max(maxHeld, held);
        }
      },
      buffered: () => (drained ? 0 : held),
    });
    manager.attach(rec.id, {
      id: 'fast',
      send: (msg) => {
        if (msg.t === 'out') {
          fastOutBytes += msg.d.length;
          fastText += msg.d;
        }
      },
      buffered: () => 0,
    });

    // Write ~5.76 MiB paced in 64 KiB bursts every 10 ms from a self-terminating Node child inside the real PTY.
    const burstScript = path.join(path.dirname(dataDir), 'burst.cjs');
    fs.writeFileSync(
      burstScript,
      [
        "const line = 'x'.repeat(1023) + '\\n';",
        'const chunk = line.repeat(64);',
        'let n = 0;',
        'const t = setInterval(() => {',
        '  if (n >= 90) {',
        '    clearInterval(t);',
        "    process.stdout.write('BP_STREAM_DONE\\n');",
        '    process.exit(0);',
        '  }',
        '  process.stdout.write(chunk);',
        '  n += 1;',
        '}, 10);',
        'setTimeout(() => process.exit(1), 20000).unref();',
      ].join('\n'),
      'utf8',
    );

    manager.input(rec.id, 'fast', `& '${process.execPath}' '${burstScript}'\r`);
    await waitFor(() => (fastText.includes('BP_STREAM_DONE') ? true : undefined), 25_000, '5.76 MiB burst completion');
    await sleep(100);

    // Fast view got the full stream (> 5 MiB); slow view was paused around the 4 MiB bound.
    expect(fastOutBytes).toBeGreaterThan(5 * 1024 * 1024);
    expect(maxHeld).toBeGreaterThan(TERMINAL_LIMITS.backlogBytes / 2);
    expect(maxHeld).toBeLessThanOrEqual(TERMINAL_LIMITS.backlogBytes + 512 * 1024);
    expect(slowOutBytes).toBeLessThan(fastOutBytes);

    // Drain slow view and confirm it receives a fresh init scrollback repaint (<= 512 KiB) instead of the stale backlog.
    drained = true;
    const repaint = await waitFor(
      () => slowMsgs.find((m, idx) => idx > 0 && m.t === 'init') as Extract<TerminalServerMessage, { t: 'init' }> | undefined,
      5_000,
      'init repaint after drain',
    );
    expect(repaint.scrollback.length).toBeLessThanOrEqual(TERMINAL_LIMITS.scrollbackChars);
    expect(repaint.scrollback).toContain('BP_STREAM_DONE');

    // Confirm slow view resumes live streaming after repaint.
    manager.input(rec.id, 'fast', "Write-Output 'POST_DRAIN_LIVE_OK'\r");
    await waitFor(
      () => slowMsgs.find((m) => m.t === 'out' && m.d.includes('POST_DRAIN_LIVE_OK')),
      15_000,
      'post-drain live output',
    );

    await manager.stopAll();
    expect(await waitPidGone(rec.pid!)).toBe(true);
  }, 60_000);

  it('captures real native child stderr emitted by terminal-host-process in telemetry (unmocked) while keeping hostRoutingSummary sanitized', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-stderr-');
    const host = await startLiveHost({
      diagnosticStderrLines: [
        '[diag] terminal-host-real-stderr-probe',
        'AttachConsole failed: real child stderr regression probe',
      ],
    });

    await waitFor(() => (host.getTelemetry().nativeStderrCount >= 2 ? true : undefined), 5_000, 'real child stderr capture');
    const tel = host.getTelemetry();
    expect(tel.backend).toBe('terminal-host');
    expect(tel.nativeStderrCount).toBeGreaterThanOrEqual(2);
    expect(tel.attachConsoleErrorCount).toBeGreaterThanOrEqual(1);
    expect(tel.nativeStderrTail.some((l) => l.includes('terminal-host-real-stderr-probe'))).toBe(true);
    expect(tel.nativeStderrTail.some((l) => l.includes('AttachConsole failed: real child stderr regression probe'))).toBe(true);

    // Confirm TerminalManager.hostRoutingSummary() never leaks stderr, PIDs, or pipe names.
    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
    managers.push(manager);
    const summary = manager.hostRoutingSummary();
    expect(summary).toEqual({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });
    expect(Object.keys(summary).sort()).toEqual([
      'active',
      'existingSessionsFailedOnCrash',
      'hostCrashCount',
      'liveSessionCount',
      'newSessionsFallbackActive',
      'routing',
    ]);
    const raw = JSON.stringify(summary);
    expect(raw).not.toContain('AttachConsole');
    expect(raw).not.toContain('terminal-host-real-stderr-probe');
    expect(raw).not.toContain(String(tel.hostPid));
  }, 30_000);

  it('survives a ConPTY concurrency soak (4 simultaneous shells created, written, resized, and ended cleanly with zero orphans)', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-soak-');
    const host = await startLiveHost();
    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
    managers.push(manager);

    const COUNT = 4;
    const records = await Promise.all(
      Array.from({ length: COUNT }, (_, i) =>
        manager.create({ root: 'project:soak', path: '', cols: 80 + i * 5, rows: 24 + i }),
      ),
    );
    expect(records).toHaveLength(COUNT);
    expect(new Set(records.map((r) => r.pid)).size).toBe(COUNT);
    expect(manager.hostRoutingSummary()).toMatchObject({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: COUNT,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });

    const outputs = Array.from({ length: COUNT }, () => '');
    const exitedFlags = Array.from({ length: COUNT }, () => false);
    records.forEach((rec, i) => {
      expect(isPidAlive(rec.pid!)).toBe(true);
      manager.attach(rec.id, {
        id: `soak-${i}`,
        send: (msg) => {
          if (msg.t === 'out') outputs[i] += msg.d;
          if (msg.t === 'exit') exitedFlags[i] = true;
        },
      });
    });

    // Concurrently resize and write distinct markers across all 4 shells.
    records.forEach((rec, i) => {
      manager.resize(rec.id, `soak-${i}`, 92 + i * 8, 28 + i * 2);
      manager.input(rec.id, `soak-${i}`, `Write-Output 'SOAK_MARKER_${i}'\r`);
    });

    await waitFor(
      () => (outputs.every((out, i) => out.includes(`SOAK_MARKER_${i}`)) ? true : undefined),
      30_000,
      'all 4 concurrent soak markers',
    );

    // End the first 2 sessions via end() concurrently and verify the remaining 2 stay healthy.
    manager.end(records[0]!.id);
    manager.end(records[1]!.id);
    await waitFor(() => (exitedFlags[0] && exitedFlags[1] ? true : undefined), 15_000, 'first 2 soak exits');
    expect(manager.hostRoutingSummary()).toMatchObject({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 2,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });
    expect(await waitPidGone(records[0]!.pid!)).toBe(true);
    expect(await waitPidGone(records[1]!.pid!)).toBe(true);

    manager.input(records[2]!.id, 'soak-2', "Write-Output 'SOAK_ALIVE_2'\r");
    manager.input(records[3]!.id, 'soak-3', "Write-Output 'SOAK_ALIVE_3'\r");
    await waitFor(
      () => (outputs[2]!.includes('SOAK_ALIVE_2') && outputs[3]!.includes('SOAK_ALIVE_3') ? true : undefined),
      20_000,
      'remaining 2 soak sessions responsive',
    );

    // End remaining sessions via stopAll() and confirm zero orphans and zero AttachConsole errors.
    await manager.stopAll();
    expect(manager.hostRoutingSummary()).toEqual({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
      lastNativeExitObserved: true,
    });
    for (const rec of records) {
      expect(await waitPidGone(rec.pid!)).toBe(true);
    }
    await sleep(250);
    expect(host.getTelemetry().attachConsoleErrorCount).toBe(0);
  }, 90_000);

  it('falls back deterministically to in-process node-pty on terminal-host startup failure (and preserves default off behavior when omitted)', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-fallback-');

    // 1. Omitted terminalHost -> routing: 'off', default in-process behavior unchanged.
    const defaultManager = new TerminalManager({ dataDir, files, jobs: null });
    managers.push(defaultManager);
    expect(defaultManager.hostRoutingSummary()).toEqual({
      active: false,
      routing: 'off',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });

    // 2. Simulated terminal-host startup failure -> routing: 'fallback', transparent in-process node-pty session works.
    const failedHost = await startLiveHost({ simulateHostStartFailure: true });
    expect(failedHost.getTelemetry().backend).toBe('in-process-fallback');

    const fallbackManager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: failedHost });
    managers.push(fallbackManager);
    expect(fallbackManager.hostRoutingSummary()).toEqual({
      active: false,
      routing: 'fallback',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: true,
    });

    const rec = await fallbackManager.create({ root: 'project:fb', path: '', cols: 90, rows: 24 });
    expect(rec.live).toBe(true);
    expect(rec.pid).toBeGreaterThan(0);
    // In-process fallback session is NOT counted as a live host-routed session.
    expect(fallbackManager.hostRoutingSummary()).toEqual({
      active: false,
      routing: 'fallback',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: true,
    });

    let out = '';
    fallbackManager.attach(rec.id, {
      id: 'fb-view',
      send: (msg) => {
        if (msg.t === 'out') out += msg.d;
      },
    });
    fallbackManager.input(rec.id, 'fb-view', "Write-Output 'STARTUP_FALLBACK_OK'\r");
    await waitFor(() => (out.includes('STARTUP_FALLBACK_OK') ? true : undefined), 20_000, 'fallback shell output');

    await fallbackManager.stopAll();
    expect(await waitPidGone(rec.pid!)).toBe(true);
  }, 45_000);

  it('supports lazy terminalHost getter wiring and records clean self-exit exitCode without AttachConsole errors', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-lazy-');
    const holder: { host?: SupervisedTerminalHostClient } = {};
    const manager = new TerminalManager({
      dataDir,
      files,
      jobs: null,
      terminalHost: () => holder.host,
    });
    managers.push(manager);

    // Before the host starts, lazy getter returns undefined -> routing is 'off'.
    expect(manager.hostRoutingSummary()).toEqual({
      active: false,
      routing: 'off',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });

    holder.host = await startLiveHost();
    expect(manager.hostRoutingSummary()).toEqual({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });

    const rec = await manager.create({ root: 'project:lazy', path: '', cols: 90, rows: 24 });
    expect(manager.hostRoutingSummary()).toEqual({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 1,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });

    const seen: TerminalServerMessage[] = [];
    manager.attach(rec.id, { id: 'lazy-view', send: (msg) => seen.push(msg) });
    manager.input(rec.id, 'lazy-view', 'exit 7\r');

    const exitMsg = await waitFor(
      () => seen.find((m) => m.t === 'exit') as Extract<TerminalServerMessage, { t: 'exit' }> | undefined,
      20_000,
      'self-exit event',
    );
    expect(exitMsg.record).toMatchObject({ live: false, endedReason: 'exited', exitCode: 7 });
    expect(manager.get(rec.id)).toMatchObject({ live: false, endedReason: 'exited', exitCode: 7 });
    expect(manager.hostRoutingSummary()).toEqual({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: false,
    });
    expect(await waitPidGone(rec.pid!)).toBe(true);
    await sleep(250);
    expect(holder.host.getTelemetry().attachConsoleErrorCount).toBe(0);
  }, 45_000);

  it('existing terminal whose host crashed does NOT survive: fails cleanly, notifies attached views, updates crash counters, and leaves zero orphaned shells', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-crash-existing-');
    const host = await startLiveHost();
    const hostPid = host.getTelemetry().hostPid!;
    expect(hostPid).toBeGreaterThan(0);

    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
    managers.push(manager);

    const s1 = await manager.create({ root: 'project:crash', path: '', cols: 90, rows: 24 });
    const s2 = await manager.create({ root: 'project:crash', path: '', cols: 90, rows: 24 });
    expect(manager.hostRoutingSummary().liveSessionCount).toBe(2);

    const v1Msgs: TerminalServerMessage[] = [];
    const v2Msgs: TerminalServerMessage[] = [];
    let v1Out = '';
    let v2Out = '';
    manager.attach(s1.id, {
      id: 'v1',
      send: (msg) => {
        v1Msgs.push(msg);
        if (msg.t === 'out') v1Out += msg.d;
      },
    });
    manager.attach(s2.id, {
      id: 'v2',
      send: (msg) => {
        v2Msgs.push(msg);
        if (msg.t === 'out') v2Out += msg.d;
      },
    });
    manager.input(s1.id, 'v1', "Write-Output 'EXISTING_CRASH_S1'\r");
    manager.input(s2.id, 'v2', "Write-Output 'EXISTING_CRASH_S2'\r");
    await waitFor(
      () => (v1Out.includes('EXISTING_CRASH_S1') && v2Out.includes('EXISTING_CRASH_S2') ? true : undefined),
      20_000,
      'pre-crash echoes for existing sessions',
    );

    // Terminate the supervised terminal-host child unexpectedly (simulating a native crash).
    process.kill(hostPid, 'SIGKILL');

    const exit1 = await waitFor(
      () => v1Msgs.find((m) => m.t === 'exit') as Extract<TerminalServerMessage, { t: 'exit' }> | undefined,
      10_000,
      'exit notification for s1 after host crash',
    );
    const exit2 = await waitFor(
      () => v2Msgs.find((m) => m.t === 'exit') as Extract<TerminalServerMessage, { t: 'exit' }> | undefined,
      10_000,
      'exit notification for s2 after host crash',
    );
    expect(exit1.record).toMatchObject({ id: s1.id, live: false, endedReason: 'failed' });
    expect(exit2.record).toMatchObject({ id: s2.id, live: false, endedReason: 'failed' });
    expect(manager.get(s1.id)).toMatchObject({ live: false, endedReason: 'failed' });
    expect(manager.get(s2.id)).toMatchObject({ live: false, endedReason: 'failed' });
    expect(manager.hostRoutingSummary()).toEqual({
      active: false,
      routing: 'fallback',
      liveSessionCount: 0,
      hostCrashCount: 1,
      existingSessionsFailedOnCrash: 2,
      newSessionsFallbackActive: true,
    });
    // Win32 terminal_interactive Job custody tears down both hosted shells (zero orphans).
    expect(await waitPidGone(s1.pid!)).toBe(true);
    expect(await waitPidGone(s2.pid!)).toBe(true);
  }, 60_000);

  it('new terminal created after host crashed deterministically falls back to in-process node-pty with output, resize, and clean exit', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-crash-new-');
    const host = await startLiveHost();
    const hostPid = host.getTelemetry().hostPid!;
    expect(hostPid).toBeGreaterThan(0);

    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
    managers.push(manager);

    const prior = await manager.create({ root: 'project:crash-new', path: '', cols: 90, rows: 24 });
    expect(manager.hostRoutingSummary().liveSessionCount).toBe(1);

    process.kill(hostPid, 'SIGKILL');
    await waitFor(
      () => (manager.hostRoutingSummary().hostCrashCount >= 1 && manager.hostRoutingSummary().newSessionsFallbackActive ? true : undefined),
      10_000,
      'host crash transition to fallback',
    );
    expect(await waitPidGone(prior.pid!)).toBe(true);

    // Creating a new terminal after the crash must fall back deterministically to in-process node-pty without crashing the service.
    const summaryBeforeNew = manager.hostRoutingSummary();
    expect(summaryBeforeNew.newSessionsFallbackActive).toBe(true);
    expect(summaryBeforeNew.routing).toBe('fallback');
    expect(summaryBeforeNew.hostCrashCount).toBe(1);
    expect(summaryBeforeNew.existingSessionsFailedOnCrash).toBe(1);

    const fallbackRec = await manager.create({ root: 'project:crash-new', path: '', cols: 88, rows: 24 });
    expect(fallbackRec.live).toBe(true);
    expect(fallbackRec.pid).toBeGreaterThan(0);
    expect(isPidAlive(fallbackRec.pid!)).toBe(true);
    // In-process fallback session is NOT counted as a host-backed live session.
    expect(manager.hostRoutingSummary()).toEqual({
      active: false,
      routing: 'fallback',
      liveSessionCount: 0,
      hostCrashCount: 1,
      existingSessionsFailedOnCrash: 1,
      newSessionsFallbackActive: true,
    });

    const msgs: TerminalServerMessage[] = [];
    let out = '';
    manager.attach(fallbackRec.id, {
      id: 'fb-after-crash',
      send: (msg) => {
        msgs.push(msg);
        if (msg.t === 'out') out += msg.d;
      },
    });
    expect(msgs[0]).toMatchObject({ t: 'init', controller: true });

    manager.resize(fallbackRec.id, 'fb-after-crash', 112, 32);
    await sleep(150);
    manager.input(fallbackRec.id, 'fb-after-crash', "Write-Output ('POST_CRASH_FB_' + $Host.UI.RawUI.WindowSize.Width)\r");
    await waitFor(() => (out.includes('POST_CRASH_FB_112') ? true : undefined), 20_000, 'post-crash fallback resize + echo');

    manager.input(fallbackRec.id, 'fb-after-crash', 'exit 0\r');
    const exitMsg = await waitFor(
      () => msgs.find((m) => m.t === 'exit') as Extract<TerminalServerMessage, { t: 'exit' }> | undefined,
      20_000,
      'clean exit on post-crash fallback shell',
    );
    expect(exitMsg.record).toMatchObject({ id: fallbackRec.id, live: false, endedReason: 'exited', exitCode: 0 });
    expect(await waitPidGone(fallbackRec.pid!)).toBe(true);
  }, 60_000);

  it('service restart does NOT survive: fresh TerminalManager marks prior open sessions live: false with endedReason service-restart', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-restart-');
    const host = await startLiveHost();
    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
    managers.push(manager);

    const rec = await manager.create({ root: 'project:restart', path: '', cols: 90, rows: 24 });
    let out = '';
    manager.attach(rec.id, {
      id: 'pre-restart',
      send: (msg) => {
        if (msg.t === 'out') out += msg.d;
      },
    });
    manager.input(rec.id, 'pre-restart', "Write-Output 'BEFORE_SERVICE_RESTART'\r");
    await waitFor(() => (out.includes('BEFORE_SERVICE_RESTART') ? true : undefined), 20_000, 'pre-restart output');

    // Simulate a service restart reading the persisted sessions.json from the same dataDir.
    const afterRestart = new TerminalManager({ dataDir, files, jobs: null });
    managers.push(afterRestart);
    expect(afterRestart.get(rec.id)).toMatchObject({ live: false, endedReason: 'service-restart' });

    const restartMsgs: TerminalServerMessage[] = [];
    afterRestart.attach(rec.id, { id: 'post-restart', send: (msg) => restartMsgs.push(msg) });
    expect(restartMsgs).toHaveLength(1);
    expect(restartMsgs[0]).toMatchObject({ t: 'exit', record: { id: rec.id, live: false, endedReason: 'service-restart' } });

    await manager.stopAll();
    expect(await waitPidGone(rec.pid!)).toBe(true);
  }, 45_000);

  it('degrades cleanly to in-process-fallback with explicit sanitized fallbackReason when compiled terminal-host script is missing', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-missing-script-');
    const missingParent = path.join(path.dirname(dataDir), 'private-build-stage');
    const missingScript = path.join(missingParent, 'terminal-host-process.js');

    const host = await startLiveHost({ hostScriptPath: missingScript });
    const tel = host.getTelemetry();
    expect(tel.backend).toBe('in-process-fallback');
    expect(tel.custodyMode).toBe('in-process-fallback');
    expect(tel.hostPid).toBeUndefined();
    expect(tel.fallbackReason).toContain('terminal-host-process.js');
    expect(tel.fallbackReason).toContain('missing');
    expect(tel.fallbackReason).not.toContain('private-build-stage');

    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
    managers.push(manager);
    expect(manager.hostRoutingSummary()).toEqual({
      active: false,
      routing: 'fallback',
      liveSessionCount: 0,
      hostCrashCount: 0,
      existingSessionsFailedOnCrash: 0,
      newSessionsFallbackActive: true,
    });
  }, 20_000);

  it('A1-2: hosted shells receive the exact same user environment as in-process shells while stripping service/Electron/host-auth variables', async () => {
    const saved = {
      LATTICE_A1_USER_ENV_PROBE: process.env.LATTICE_A1_USER_ENV_PROBE,
      CUSTOM_TOOLCHAIN_HOME: process.env.CUSTOM_TOOLCHAIN_HOME,
      AGENTIC_OS_A1_SECRET: process.env.AGENTIC_OS_A1_SECRET,
      ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
    };
    process.env.LATTICE_A1_USER_ENV_PROBE = 'user_env_preserved_ok';
    process.env.CUSTOM_TOOLCHAIN_HOME = 'C:\\custom-toolchain-probe';
    process.env.AGENTIC_OS_A1_SECRET = 'must_not_leak_service';
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.env.NODE_OPTIONS = '--title=must_not_leak';

    try {
      const { dataDir: hostDataDir, files: hostFiles } = makeWorkspace('lattice-a1-env-host-');
      const { dataDir: localDataDir, files: localFiles } = makeWorkspace('lattice-a1-env-local-');
      const host = await startLiveHost();
      const hostedMgr = new TerminalManager({ dataDir: hostDataDir, files: hostFiles, jobs: null, terminalHost: host });
      const localMgr = new TerminalManager({ dataDir: localDataDir, files: localFiles, jobs: null });
      managers.push(hostedMgr, localMgr);

      const dumpPathHost = path.join(hostDataDir, 'hosted-env.json');
      const dumpPathLocal = path.join(localDataDir, 'local-env.json');

      const sHosted = await hostedMgr.create({ root: 'project:envh', path: '', cols: 100, rows: 30 });
      const sLocal = await localMgr.create({ root: 'project:envl', path: '', cols: 100, rows: 30 });
      let hostedOut = '';
      let localOut = '';
      hostedMgr.attach(sHosted.id, { id: 'vh', send: (m) => { if (m.t === 'out') hostedOut += m.d; } });
      localMgr.attach(sLocal.id, { id: 'vl', send: (m) => { if (m.t === 'out') localOut += m.d; } });

      // The PTY echoes the command before Set-Content closes the file. Only its output may contain the complete marker.
      const dumpCmd = (outFile: string, side: 'HOST' | 'LOCAL') => {
        const command = `$h = @{}; Get-ChildItem Env: | ForEach-Object { $h[$_.Name.ToUpperInvariant()] = $_.Value }; $h | ConvertTo-Json -Compress | Set-Content -LiteralPath '${outFile}' -Encoding UTF8 -ErrorAction Stop; Write-Output ('ENV_' + '${side}_DONE')\r`;
        expect(command).not.toContain(`ENV_${side}_DONE`);
        return command;
      };

      hostedMgr.input(sHosted.id, 'vh', dumpCmd(dumpPathHost, 'HOST'));
      localMgr.input(sLocal.id, 'vl', dumpCmd(dumpPathLocal, 'LOCAL'));

      await waitFor(() => (hostedOut.includes('ENV_HOST_DONE') && fs.existsSync(dumpPathHost) ? true : undefined), 25_000, 'hosted env dump');
      await waitFor(() => (localOut.includes('ENV_LOCAL_DONE') && fs.existsSync(dumpPathLocal) ? true : undefined), 25_000, 'local env dump');

      const hostedEnv = JSON.parse(fs.readFileSync(dumpPathHost, 'utf8').replace(/^\uFEFF/, '')) as Record<string, string>;
      const localEnv = JSON.parse(fs.readFileSync(dumpPathLocal, 'utf8').replace(/^\uFEFF/, '')) as Record<string, string>;

      // Hosted shell must not be truncated to the 18-key daemon allowlist and must match in-process shell user vars.
      expect(Object.keys(hostedEnv).length).toBeGreaterThan(20);
      expect(hostedEnv.LATTICE_A1_USER_ENV_PROBE).toBe('user_env_preserved_ok');
      expect(localEnv.LATTICE_A1_USER_ENV_PROBE).toBe('user_env_preserved_ok');
      expect(hostedEnv.CUSTOM_TOOLCHAIN_HOME).toBe('C:\\custom-toolchain-probe');
      expect(localEnv.CUSTOM_TOOLCHAIN_HOME).toBe('C:\\custom-toolchain-probe');
      expect(hostedEnv.TERM_PROGRAM).toBe('AgenticOS');
      expect(localEnv.TERM_PROGRAM).toBe('AgenticOS');
      expect(hostedEnv.APPDATA).toBe(localEnv.APPDATA);
      expect(hostedEnv.LOCALAPPDATA).toBe(localEnv.LOCALAPPDATA);
      expect(hostedEnv.USERPROFILE).toBe(localEnv.USERPROFILE);
      expect(hostedEnv.PATH).toBe(localEnv.PATH);

      // Service-only, Electron, NODE_OPTIONS, and host IPC auth variables must be absent in both shells.
      for (const blocked of ['AGENTIC_OS_A1_SECRET', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'LATTICE_TERMINAL_HOST_AUTH', 'LATTICE_TERMINAL_HOST_ENDPOINT']) {
        expect(hostedEnv[blocked]).toBeUndefined();
        expect(localEnv[blocked]).toBeUndefined();
      }

      // Every non-PowerShell-internal env key seen in the in-process shell is also present with the same value in the hosted shell.
      const psInternal = new Set(['PSMODULEPATH', 'PROMPT', '__COMPAT_LAYER']);
      for (const [key, val] of Object.entries(localEnv)) {
        if (psInternal.has(key)) continue;
        expect(hostedEnv[key]).toBe(val);
      }

      await hostedMgr.stopAll();
      await localMgr.stopAll();
      expect(await waitPidGone(sHosted.pid!)).toBe(true);
      expect(await waitPidGone(sLocal.pid!)).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 60_000);

  it('A1-1: stop() skips in-process sessions already ending (matching switch-off behavior)', async () => {
    const { dataDir, files } = makeWorkspace('lattice-a1-stop-');
    let endJobCalls = 0;
    let releaseEndJob!: () => void;
    const endJobHeld = new Promise<void>((resolve) => { releaseEndJob = resolve; });
    const fakeJobs = {
      ownTerminal: async () => 'job-1',
      endJob: async () => {
        endJobCalls += 1;
        await endJobHeld;
        return { result: 'ended' as const, remaining: 0 };
      },
      detach: () => undefined,
      release: async () => 'released' as const,
    };
    const manager = new TerminalManager({ dataDir, files, jobs: fakeJobs });
    managers.push(manager);

    const rec = await manager.create({ root: 'project:a11', path: '', cols: 90, rows: 24 });
    manager.end(rec.id);
    await waitFor(() => (endJobCalls === 1 ? true : undefined), 5_000, 'end() entered endJob');

    // Release the held endJob after 150ms; stop() must NOT await end()'s in-flight promise on localLives
    // and must never invoke endJob a second time for the already-ending session.
    const t0 = Date.now();
    setTimeout(() => releaseEndJob(), 200);
    await manager.stop();
    expect(endJobCalls).toBe(1);
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(await waitPidGone(rec.pid!)).toBe(true);
  }, 30_000);

  it('Checkpoint C1: live PowerShell PTY survives service restart via terminal-host.key with scrollback replay and re-established Win32 custody, then cleans up with zero orphans on Quit', async () => {
    const { dataDir, files } = makeWorkspace('lattice-c1-term-restart-');
    const descPath = terminalHostDescriptorPath(dataDir);

    // 1. Seed a stale/corrupt terminal-host.key first to verify fail-closed recovery on boot.
    fs.mkdirSync(path.dirname(descPath), { recursive: true });
    fs.writeFileSync(descPath, '{"version":1,"corrupt":true}', 'utf8');

    const host1 = await startLiveHost({
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 60_000,
    });
    const tel1 = host1.getTelemetry();
    expect(tel1.backend).toBe('terminal-host');
    expect(tel1.custodyMode).toBe('win32-job');
    expect(tel1.survivesServiceRestart).toBe(true);
    expect(host1.isReattached()).toBe(false);
    expect(fs.existsSync(descPath)).toBe(true);
    const hostPid = tel1.hostPid!;
    expect(hostPid).toBeGreaterThan(0);

    const manager1 = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host1, expectHostReattach: true });
    managers.push(manager1);
    const rec = await manager1.create({ root: 'project:restart', path: '', cols: 100, rows: 30 });
    expect(rec.live).toBe(true);
    expect(rec.hosted).toBe(true);
    const shellPid = rec.pid!;
    expect(isPidAlive(shellPid)).toBe(true);

    let preOut = '';
    manager1.attach(rec.id, {
      id: 'pre-view',
      send: (msg) => { if (msg.t === 'out') preOut += msg.d; },
    });
    manager1.input(rec.id, 'pre-view', "Write-Output 'C1_TERM_PRE_1'\r");
    await waitFor(() => (preOut.includes('C1_TERM_PRE_1') ? true : undefined), 20_000, 'pre-restart terminal output');

    // Queue delayed output to print while service #1 is detached.
    manager1.input(rec.id, 'pre-view', "Start-Sleep -Milliseconds 300; Write-Output 'C1_TERM_MID_2'\r");

    // --- Service #1 detaches for restart (NOT user Quit) ---
    await manager1.stop({ preserveHosted: true });
    await host1.shutdown({ leaveHostRunning: true });

    // Host PID, shell PID, and terminal-host.key all survive across the service stop!
    expect(fs.existsSync(descPath)).toBe(true);
    expect(isPidAlive(hostPid)).toBe(true);
    expect(isPidAlive(shellPid)).toBe(true);
    await sleep(500);

    // --- Service #2 boots on the same dataDir and reattaches automatically ---
    const host2 = await startLiveHost({
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 60_000,
    });
    const tel2 = host2.getTelemetry();
    expect(tel2.backend).toBe('terminal-host');
    expect(tel2.custodyMode).toBe('win32-job');
    expect(tel2.reattached).toBe(true);
    expect(tel2.survivesServiceRestart).toBe(true);
    expect(tel2.hostPid).toBe(hostPid);
    expect(host2.isReattached()).toBe(true);

    const manager2 = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host2, expectHostReattach: true });
    managers.push(manager2);
    const recon = await manager2.reattachHostedSessions();
    expect(recon).toEqual({ reattached: 1, ended: 0 });
    expect(manager2.get(rec.id)).toMatchObject({ live: true, pid: shellPid });
    expect(manager2.hostRoutingSummary()).toMatchObject({
      active: true,
      routing: 'live-pty-host',
      liveSessionCount: 1,
      survivesServiceRestart: true,
      reattachedSessionCount: 1,
    });

    const postMsgs: TerminalServerMessage[] = [];
    let postOut = '';
    manager2.attach(rec.id, {
      id: 'post-view',
      send: (msg) => {
        postMsgs.push(msg);
        if (msg.t === 'out') postOut += msg.d;
      },
    });
    const init = postMsgs[0] as Extract<TerminalServerMessage, { t: 'init' }>;
    expect(init.t).toBe('init');
    expect(init.record.live).toBe(true);
    expect(init.scrollback).toContain('C1_TERM_PRE_1');
    await waitFor(() => ((init.scrollback + postOut).includes('C1_TERM_MID_2') ? true : undefined), 15_000, 'mid-restart scrollback');

    // Confirm live interactive I/O continues on the exact same PowerShell process.
    manager2.input(rec.id, 'post-view', "Write-Output ('C1_TERM_POST_3_' + $PID)\r");
    await waitFor(() => (postOut.includes(`C1_TERM_POST_3_${shellPid}`) ? true : undefined), 20_000, 'post-restart live shell output');

    // Explicit full Quit ends the reattached shell PID, host PID, and deletes terminal-host.key (zero orphans!).
    await manager2.stop();
    await host2.shutdown();
    expect(await waitPidGone(shellPid, 10_000)).toBe(true);
    expect(await waitPidGone(hostPid, 10_000)).toBe(true);
    expect(fs.existsSync(descPath)).toBe(false);
  }, 60_000);

  it('Checkpoint C1: detached terminal-host self-terminates with zero orphans when bounded orphanGraceMs expires without a restart', async () => {
    const { dataDir, files } = makeWorkspace('lattice-c1-term-orphan-');
    const descPath = terminalHostDescriptorPath(dataDir);

    const host = await startLiveHost({
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 600,
    });
    const hostPid = host.getTelemetry().hostPid!;
    expect(hostPid).toBeGreaterThan(0);

    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host, expectHostReattach: true });
    managers.push(manager);
    const rec = await manager.create({ root: 'project:orphan', path: '', cols: 90, rows: 24 });
    const shellPid = rec.pid!;
    expect(isPidAlive(shellPid)).toBe(true);

    await manager.stop({ preserveHosted: true });
    await host.shutdown({ leaveHostRunning: true });
    expect(fs.existsSync(descPath)).toBe(true);

    // Without any replacement service, bounded orphanGraceMs (600 ms) ends both host and shell and cleans up terminal-host.key.
    expect(await waitPidGone(hostPid, 10_000)).toBe(true);
    expect(await waitPidGone(shellPid, 10_000)).toBe(true);
    expect(fs.existsSync(descPath)).toBe(false);
  }, 40_000);

  it('Checkpoint C1 follow-ups: orphan-grace stop sweeps breakaway grandchildren and reattached Quit force-kills stalling terminal-host', async () => {
    const { dataDir, files } = makeWorkspace('lattice-c1-grandchild-');
    const descPath = terminalHostDescriptorPath(dataDir);

    // 1. Start persistent terminal-host with short orphanGraceMs (700 ms).
    const host1 = await startLiveHost({
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 700,
    });
    const hostPid = host1.getTelemetry().hostPid!;
    expect(hostPid).toBeGreaterThan(0);

    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host1, expectHostReattach: true });
    managers.push(manager);
    const rec = await manager.create({ root: 'project:grandchild', path: '', cols: 90, rows: 24 });
    const shellPid = rec.pid!;
    expect(isPidAlive(shellPid)).toBe(true);

    let out = '';
    manager.attach(rec.id, { id: 'gc-view', send: (m) => { if (m.t === 'out') out += m.d; } });
    // Spawn a detached breakaway grandchild (hidden PowerShell sleeping 60s) from the hosted shell and print its PID.
    const gcPidFile = path.join(dataDir, 'gc-pid.txt');
    manager.input(
      rec.id,
      'gc-view',
      `$p = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 60' -WindowStyle Hidden -PassThru; Set-Content -Path '${gcPidFile}' -Value $p.Id; Write-Output ('GC_SPAWNED_' + $p.Id)\r`,
    );
    await waitFor(() => (out.includes('GC_SPAWNED_') && fs.existsSync(gcPidFile) ? true : undefined), 20_000, 'grandchild spawned');
    const grandchildPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(grandchildPid)).toBe(true);

    try {
      // Detach for restart with NO replacement service -> orphanTimer expires after 700ms and sweeps host + shell + breakaway grandchild!
      await manager.stop({ preserveHosted: true });
      await host1.shutdown({ leaveHostRunning: true });

      expect(await waitPidGone(hostPid, 15_000)).toBe(true);
      expect(await waitPidGone(shellPid, 10_000)).toBe(true);
      expect(await waitPidGone(grandchildPid, 10_000)).toBe(true);
      expect(fs.existsSync(descPath)).toBe(false);
    } finally {
      if (isPidAlive(grandchildPid)) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }

    // 2. Reattached terminal-host that stalls on `shutdown` RPC is force-killed on full Quit via verified identity and .key removed.
    const stallDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c1-reatt-stall-'));
    tempDirs.push(stallDir);
    const stallDataDir = path.join(stallDir, 'data');
    const stallDescPath = terminalHostDescriptorPath(stallDataDir);
    const stallEndpoint = `\\\\.\\pipe\\lattice-c1-stall-reatt-${process.pid}-${Date.now()}`;
    const stallToken = 'd'.repeat(64);
    const stallScript = path.join(stallDir, 'stall-reattach.mjs');
    const stallBuildId = resolveCurrentHostBuildId();
    fs.writeFileSync(
      stallScript,
      [
        "import net from 'node:net';",
        `const endpoint = ${JSON.stringify(stallEndpoint)};`,
        `const buildId = ${JSON.stringify(stallBuildId)};`,
        'const server = net.createServer((socket) => {',
        '  socket.setEncoding("utf8");',
        '  let buf = "";',
        '  socket.on("data", (chunk) => {',
        '    buf += chunk;',
        '    for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {',
        '      const line = buf.slice(0, nl).trim();',
        '      buf = buf.slice(nl + 1);',
        '      if (!line) continue;',
        '      const frame = JSON.parse(line);',
        '      if (frame.op === "hello") socket.write(JSON.stringify({ id: frame.id, ok: true, value: { authenticated: true, hostPid: process.pid, buildId } }) + "\\n");',
        '      else if (frame.op === "ping") socket.write(JSON.stringify({ id: frame.id, ok: true, value: { pong: true, hostPid: process.pid, buildId } }) + "\\n");',
        '      else if (frame.op === "claimChallenge") socket.write(JSON.stringify({ id: frame.id, ok: true, value: { required: false } }) + "\\n");',
        '      else if (frame.op === "claimController") socket.write(JSON.stringify({ id: frame.id, ok: true, value: { claimed: true, hostPid: process.pid } }) + "\\n");',
        '      // Intentionally ignore "shutdown" RPC to exercise verified Quit force-kill fallback.',
        '    }',
        '  });',
        '});',
        'server.listen(endpoint, () => { process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + "\\n"); });',
        'setInterval(() => undefined, 60_000);',
      ].join('\n'),
      'utf8',
    );
    const stallChild = spawn(process.execPath, [stallScript], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    try {
      await new Promise<void>((resolve, reject) => {
        let s = '';
        const t = setTimeout(() => reject(new Error('stall child ready timeout')), 10_000);
        t.unref?.();
        stallChild.stdout?.on('data', (c: Buffer) => {
          s += c.toString('utf8');
          if (s.includes('"ready":true')) { clearTimeout(t); resolve(); }
        });
        stallChild.once('exit', (code) => { clearTimeout(t); reject(new Error(`stall child exited ${String(code)}`)); });
      });
      const stallId = await inspectProcessIdentity(stallChild.pid!);
      const fakeBroker = {
        health: () => ({ backend: 'rust-broker-5b' }),
        reownTerminal: async () => ({ result: 'attached' }),
        terminateTree: async () => undefined,
        shutdown: async () => undefined,
      };
      writeHostDescriptor(stallDescPath, {
        version: HOST_DESCRIPTOR_VERSION,
        kind: 'terminal-host',
        protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
        buildId: stallBuildId,
        dataDir: stallDataDir,
        endpoint: stallEndpoint,
        authToken: stallToken,
        hostPid: stallChild.pid!,
        ...(stallId.createdAt ? { hostCreatedAt: stallId.createdAt } : {}),
        hostCreatedAtNs: '1700000000000000000',
        ...(stallId.executable ? { hostExecutable: stallId.executable } : {}),
        spawnedByPid: process.pid,
        startedAt: new Date().toISOString(),
        orphanGraceMs: 45_000,
      });

      const reattClient = new SupervisedTerminalHostClient({
        dataDir: stallDataDir,
        persistAcrossRestart: true,
        processHost: fakeBroker as never,
      });
      await reattClient.start();
      expect(reattClient.isReattached()).toBe(true);

      // Full Quit: shutdown RPC times out, terminateTree is a no-op stub -> verified force-kill fallback MUST kill stallChild and delete .key!
      await reattClient.shutdown();
      expect(await waitPidGone(stallChild.pid!, 6_000)).toBe(true);
      expect(fs.existsSync(stallDescPath)).toBe(false);
    } finally {
      if (stallChild.pid && isPidAlive(stallChild.pid)) {
        try { stallChild.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
  }, 60_000);

  it('Checkpoint C1 Item #8: orphan-grace sweep ends hosted shell and in-job grandchild while SPARING a CREATE_BREAKAWAY_FROM_JOB (0x01000000) process', async () => {
    const { dataDir, files } = makeWorkspace('lattice-c1-breakaway-spare-');
    const descPath = terminalHostDescriptorPath(dataDir);

    const host = await startLiveHost({
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 700,
    });
    const hostPid = host.getTelemetry().hostPid!;
    expect(hostPid).toBeGreaterThan(0);

    const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host, expectHostReattach: true });
    managers.push(manager);
    const rec = await manager.create({ root: 'project:breakaway', path: '', cols: 100, rows: 24 });
    const shellPid = rec.pid!;
    expect(isPidAlive(shellPid)).toBe(true);

    let out = '';
    manager.attach(rec.id, { id: 'bw-view', send: (m) => { if (m.t === 'out') out += m.d; } });

    const inJobPidFile = path.join(dataDir, 'injob-pid.txt');
    const breakawayPidFile = path.join(dataDir, 'breakaway-pid.txt');
    const spawnPs = path.join(dataDir, 'spawn-both.ps1');
    fs.writeFileSync(
      spawnPs,
      [
        "$ErrorActionPreference = 'Stop'",
        "$inJob = Start-Process -FilePath powershell.exe -ArgumentList '-NoLogo','-NoProfile','-Command','Start-Sleep -Seconds 60' -WindowStyle Hidden -PassThru",
        `Set-Content -Path '${inJobPidFile.replace(/'/g, "''")}' -Value $inJob.Id`,
        "Add-Type @'",
        'using System;',
        'using System.Runtime.InteropServices;',
        'public static class BreakawayLauncher {',
        '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
        '  public struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError; }',
        '  [StructLayout(LayoutKind.Sequential)]',
        '  public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }',
        '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
        '  public static extern bool CreateProcess(string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);',
        '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);',
        '  public static int Launch(string cmdLine) {',
        '    STARTUPINFO si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO));',
        '    PROCESS_INFORMATION pi;',
        '    // CREATE_BREAKAWAY_FROM_JOB (0x01000000) | CREATE_NO_WINDOW (0x08000000)',
        '    bool ok = CreateProcess(null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, 0x09000000u, IntPtr.Zero, null, ref si, out pi);',
        '    if (!ok) throw new Exception("CreateProcess failed Win32=" + Marshal.GetLastWin32Error());',
        '    int pid = pi.dwProcessId;',
        '    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);',
        '    return pid;',
        '  }',
        '}',
        "'@",
        '$bwPid = [BreakawayLauncher]::Launch("powershell.exe -NoLogo -NoProfile -Command Start-Sleep -Seconds 60")',
        `Set-Content -Path '${breakawayPidFile.replace(/'/g, "''")}' -Value $bwPid`,
        'Write-Output ("BOTH_SPAWNED_" + $inJob.Id + "_" + $bwPid)',
      ].join('\n'),
      'utf8',
    );

    manager.input(rec.id, 'bw-view', `& '${spawnPs.replace(/'/g, "''")}'\r`);
    await waitFor(
      () => (out.includes('BOTH_SPAWNED_') && fs.existsSync(inJobPidFile) && fs.existsSync(breakawayPidFile) ? true : undefined),
      25_000,
      'in-job and breakaway processes spawned',
    );
    const inJobPid = Number(fs.readFileSync(inJobPidFile, 'utf8').trim());
    const breakawayPid = Number(fs.readFileSync(breakawayPidFile, 'utf8').trim());
    expect(inJobPid).toBeGreaterThan(0);
    expect(breakawayPid).toBeGreaterThan(0);
    expect(isPidAlive(inJobPid)).toBe(true);
    expect(isPidAlive(breakawayPid)).toBe(true);

    try {
      await manager.stop({ preserveHosted: true });
      await host.shutdown({ leaveHostRunning: true });

      // Orphan-grace sweep MUST terminate host, shell, and in-job grandchild, while SPARING the breakaway process!
      expect(await waitPidGone(hostPid, 15_000)).toBe(true);
      expect(await waitPidGone(shellPid, 10_000)).toBe(true);
      expect(await waitPidGone(inJobPid, 10_000)).toBe(true);
      expect(fs.existsSync(descPath)).toBe(false);
      await sleep(300);
      expect(isPidAlive(breakawayPid)).toBe(true);
    } finally {
      for (const pid of [inJobPid, breakawayPid]) {
        if (pid > 0 && isPidAlive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
    }
  }, 60_000);

  it('Checkpoint C1 Fault #3: refuses restartDetach with SESSION_JOB_MISSING unless every live session has its own job, keeping outer KILL_ON_JOB_CLOSE intact and ending cleanly with zero orphans', async () => {
    const { dataDir, files } = makeWorkspace('lattice-c1-fault3-');
    const realBroker = await createProcessHost({ backend: 'rust-broker-5b' });
    let releaseCalls = 0;
    const spiedBroker = Object.assign(Object.create(Object.getPrototypeOf(realBroker)), realBroker, {
      release: async (key: string) => {
        releaseCalls += 1;
        return realBroker.release(key);
      },
    }) as ProcessHost;

    const host = new SupervisedTerminalHostClient({
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
      disableInnerBrokerForTest: true,
      processHost: spiedBroker,
    });
    hosts.push(host);
    try {
      await host.start();
      const tel = host.getTelemetry();
      expect(tel.backend).toBe('terminal-host');
      expect(tel.custodyMode).toBe('win32-job');
      const hostPid = tel.hostPid!;
      expect(hostPid).toBeGreaterThan(0);

      const manager = new TerminalManager({ dataDir, files, jobs: null, terminalHost: host });
      managers.push(manager);

      const rec = await manager.create({ root: 'project:fault3', path: '', cols: 90, rows: 24 });
      const shellPid = rec.pid!;
      expect(shellPid).toBeGreaterThan(0);
      expect(isPidAlive(shellPid)).toBe(true);

      const sessions = await host.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions.find((s) => s.sessionId === rec.id || s.pid === shellPid)?.hasJobCustody).toBe(false);

      // Direct detachForRestart RPC MUST refuse with SESSION_JOB_MISSING while an unowned live session exists.
      const hostRpc = host as unknown as {
        rpc: (op: string, payload: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
      };
      await expect(hostRpc.rpc('detachForRestart', { graceMs: 45_000 }, 2_000)).rejects.toThrow(/SESSION_JOB_MISSING|lack per-session Win32 job custody/i);

      // shutdown({ leaveHostRunning: true }) MUST NOT call release() on the outer KILL_ON_JOB_CLOSE job when
      // detachForRestart refuses — instead it keeps outer custody intact and falls through to full teardown.
      await host.shutdown({ leaveHostRunning: true });
      expect(releaseCalls).toBe(0);
      expect(await waitPidGone(hostPid, 8_000)).toBe(true);
      expect(await waitPidGone(shellPid, 8_000)).toBe(true);
      expect(fs.existsSync(terminalHostDescriptorPath(dataDir))).toBe(false);
    } finally {
      await host.shutdown().catch(() => undefined);
      await realBroker.shutdown().catch(() => undefined);
    }
  }, 45_000);
});

describe('Track A1 platform-independent terminal-host entry resolution & J10-04 shell env sanitization', () => {
  it('resolves compiled dist/ terminal-host-process.js with plain node (zero tsx or --experimental-strip-types flags)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-a1-dist-entry-'));
    try {
      const distTermDir = path.join(tmpRoot, 'dist', 'server', 'server', 'terminal');
      fs.mkdirSync(distTermDir, { recursive: true });
      const compiledClient = path.join(distTermDir, 'terminal-host-client.js');
      const compiledHost = path.join(distTermDir, 'terminal-host-process.js');
      fs.writeFileSync(compiledHost, '// compiled host stub\n', 'utf8');

      const entry = resolveTerminalHostEntry(compiledClient);
      expect(entry.exists).toBe(true);
      expect(entry.isTypeScript).toBe(false);
      expect(entry.scriptPath).toBe(compiledHost);
      expect(entry.nodeArgs).toEqual([compiledHost]);
      const joinedArgs = entry.nodeArgs.join(' ');
      expect(joinedArgs).not.toContain('tsx');
      expect(joinedArgs).not.toContain('--experimental-strip-types');

      const missingEntry = resolveTerminalHostEntry(path.join(tmpRoot, 'empty-dist', 'terminal-host-client.js'));
      expect(missingEntry.exists).toBe(false);
      expect(missingEntry.isTypeScript).toBe(false);
      expect(missingEntry.nodeArgs).toEqual([path.join(tmpRoot, 'empty-dist', 'terminal-host-process.js')]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('J10-04: buildTerminalShellEnv strips LATTICE_TERMINAL_HOST_*, ELECTRON_*, AGENTIC_OS_*, and NODE_OPTIONS while preserving user env', () => {
    const sanitized = buildTerminalShellEnv({
      PATH: 'C:\\Tools\\bin',
      USER_TOOLCHAIN_HOME: 'C:\\UserToolchain',
      LATTICE_TERMINAL_HOST_AUTH: 'secret-token-must-be-stripped',
      LATTICE_TERMINAL_HOST_ENDPOINT: '\\\\.\\pipe\\lattice-terminal-host-secret',
      LATTICE_TERMINAL_HOST_DIAG_STDERR: 'diag-line',
      lattice_terminal_host_lowercase: 'strip-case-insensitive',
      ELECTRON_RUN_AS_NODE: '1',
      AGENTIC_OS_INTERNAL_TOKEN: 'strip-service-internal',
      NODE_OPTIONS: '--max-old-space-size=8192',
    });

    expect(sanitized.PATH).toBe('C:\\Tools\\bin');
    expect(sanitized.USER_TOOLCHAIN_HOME).toBe('C:\\UserToolchain');
    expect(sanitized.TERM_PROGRAM).toBe('AgenticOS');
    expect(sanitized.LATTICE_TERMINAL_HOST_AUTH).toBeUndefined();
    expect(sanitized.LATTICE_TERMINAL_HOST_ENDPOINT).toBeUndefined();
    expect(sanitized.LATTICE_TERMINAL_HOST_DIAG_STDERR).toBeUndefined();
    expect(sanitized.lattice_terminal_host_lowercase).toBeUndefined();
    expect(sanitized.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(sanitized.AGENTIC_OS_INTERNAL_TOKEN).toBeUndefined();
    expect(sanitized.NODE_OPTIONS).toBeUndefined();
  });

  it('Track A / Fix 6: resolveNodeHostExecutable always uses the app own Node (process.execPath + ELECTRON_RUN_AS_NODE=1 inside Electron, never searching PATH)', () => {
    // 1. Non-Electron: keeps process.execPath with empty envOverrides.
    const nonElectron = resolveNodeHostExecutable({
      isElectron: false,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
    });
    expect(nonElectron).toEqual({
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      envOverrides: {},
      source: 'process-execPath',
    });

    const fakeElectronExe = 'C:\\Users\\test\\AppData\\Local\\Programs\\Lattice Aspect v2\\Lattice Aspect v2.exe';
    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-act-a-node-'));
    const priorPath = process.env.PATH;
    try {
      // Put a decoy node.exe first on PATH to prove Electron NEVER picks PATH node over its own executable.
      const decoyNodeExe = path.join(tmpBinDir, process.platform === 'win32' ? 'node.exe' : 'node');
      fs.writeFileSync(decoyNodeExe, 'decoy-node', 'utf8');
      process.env.PATH = `${tmpBinDir}${path.delimiter}${priorPath ?? ''}`;

      const inElectron = resolveNodeHostExecutable({
        isElectron: true,
        execPath: fakeElectronExe,
      });
      expect(inElectron).toEqual({
        execPath: fakeElectronExe,
        envOverrides: { ELECTRON_RUN_AS_NODE: '1' },
        source: 'electron-run-as-node',
      });
      expect(inElectron.execPath.toLowerCase()).not.toBe(decoyNodeExe.toLowerCase());

      // Confirm sanitizeSpawnEnv preserves ELECTRON_RUN_AS_NODE=1 when passed via explicitOverrides.
      const childEnv = sanitizeSpawnEnv(process.env, {
        explicitOverrides: { ...inElectron.envOverrides, NODE_NO_WARNINGS: '1' },
      });
      expect(childEnv.ELECTRON_RUN_AS_NODE).toBe('1');
    } finally {
      process.env.PATH = priorPath;
      fs.rmSync(tmpBinDir, { recursive: true, force: true });
    }
  });

  it('shutdown() uses a bounded 2s shutdown RPC timeout and terminates a host child that stalls on shutdown', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-term-stall-'));
    const stubPath = path.join(tmpDir, 'stalling-host.mjs');
    fs.writeFileSync(stubPath, [
      "import net from 'node:net';",
      'const endpoint = process.env.LATTICE_TERMINAL_HOST_ENDPOINT;',
      'const server = net.createServer((socket) => {',
      '  socket.setEncoding("utf8");',
      '  let buf = "";',
      '  socket.on("data", (chunk) => {',
      '    buf += chunk;',
      '    for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {',
      '      const line = buf.slice(0, nl).trim();',
      '      buf = buf.slice(nl + 1);',
      '      if (!line) continue;',
      '      const frame = JSON.parse(line);',
      '      if (frame.op === "hello") {',
      '        socket.write(JSON.stringify({ id: frame.id, ok: true, value: {} }) + "\\n");',
      '      } else if (frame.op === "ping") {',
      '        socket.write(JSON.stringify({ id: frame.id, ok: true, value: { pong: true } }) + "\\n");',
      '      }',
      '    }',
      '  });',
      '});',
      'server.listen(endpoint, () => { process.stdout.write(JSON.stringify({ ready: true }) + "\\n"); });',
      'setInterval(() => undefined, 60_000);',
    ].join('\n'), 'utf8');

    const client = new SupervisedTerminalHostClient({
      hostScriptPath: stubPath,
      requestTimeoutMs: 15_000,
    });
    try {
      await client.start();
      const telemetry = client.getTelemetry();
      expect(telemetry.backend).toBe('terminal-host');
      const hostPid = telemetry.hostPid;
      expect(hostPid).toBeGreaterThan(0);

      const startedAt = Date.now();
      await client.shutdown();
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(8_000);
      expect(await waitPidGone(hostPid!, 5_000)).toBe(true);
    } finally {
      await client.shutdown().catch(() => undefined);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
