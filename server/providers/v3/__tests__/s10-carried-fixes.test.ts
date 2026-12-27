import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeHandle } from '../../../agents/managed/contract.js';
import { createContext } from '../../../app.js';
import { loadConfig } from '../../../config.js';
import { RuntimeHostServer } from '../../../runtime-host/host-process.js';
import { createLocalIpcEndpoint } from '../../../runtime-host/transport.js';
import type {
  CancelTurnResult,
  ProviderCapabilities,
  ProviderDriver,
  ProviderSession,
  ProviderTurnInput,
  ProviderTurnSink,
} from '../index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..');
const IS_WIN32 = process.platform === 'win32';

const STANDIN_CAPS: ProviderCapabilities = {
  streaming: true,
  cooperativeStop: true,
  interactiveApprovals: true,
  interactiveQuestions: true,
  hostTools: true,
  mcpGating: true,
  mcpReadOnly: true,
  attachments: true,
  directImages: true,
  toolPictures: false,
  nativeTitleSync: true,
  ephemeralHelperMode: true,
  backgroundTasks: false,
  subagents: false,
  fork: false,
  rewind: false,
  compact: false,
  confinementModes: ['read-only', 'project-restricted', 'standard-local', 'trusted'],
};

interface ManagedInternals {
  readonly handles: Map<string, { readonly handle: RuntimeHandle; readonly hosted?: boolean }>;
}

describe('Stage 10 carried fixes (broker-off hosted stop honesty, launch-v2 master opt-out, dead runtime-host status)', () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => undefined);
    }
    while (dirs.length) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Fix 1: broker-off + hosted turn preserves forced-stop honesty across endOwned, interrupt, close, and reattached turns without breaking non-hosted legacy catch behavior', async () => {
    const root = mkTemp('lattice-s10-fix1-');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(journalDir, { recursive: true });

    const endpoint = createLocalIpcEndpoint('lattice-s10-fix1');
    const authToken = 'd'.repeat(64);

    let cancelMode: 'unreleased' | 'throw' | 'clean' = 'unreleased';
    let releaseTurn!: () => void;
    let markStarted!: () => void;
    const turnGate = new Promise<void>((r) => { releaseTurn = r; });
    const turnStarted = new Promise<void>((r) => { markStarted = r; });

    const hostServer = new RuntimeHostServer({
      journalDir,
      endpoint,
      authToken,
      defaultDriversFailClosed: false,
    });

    const hostDriver: ProviderDriver = {
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: STANDIN_CAPS,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          lifecycle: 'persistent',
          visibility: spec.visibility,
          capabilities: STANDIN_CAPS,
          async dispatchTurn(input: ProviderTurnInput, sink: ProviderTurnSink) {
            sink.emit({ kind: 'identified', nativeId: 'native-s10-fix1' });
            sink.emit({ kind: 'acknowledged', nativeTurnId: `nt-${input.operationId}` });
            markStarted();
            await turnGate;
            return {
              operationId: input.operationId,
              state: 'interrupted',
              nativeTurnId: `nt-${input.operationId}`,
              text: '',
              executionEnded: true,
              resourceState: 'resources_released',
            };
          },
          async cancelTurn(): Promise<CancelTurnResult> {
            if (cancelMode === 'throw') {
              throw new Error('Simulated runtime host forced-stop transport error');
            }
            if (cancelMode === 'unreleased') {
              return {
                cancelled: true,
                cooperative: false,
                executionEnded: false,
                resourcesReleased: false,
                detail: 'Hosted descendants still running after forced stop.',
              };
            }
            return {
              cancelled: true,
              cooperative: false,
              executionEnded: true,
              resourcesReleased: true,
            };
          },
          async respondControl() { return { accepted: true, state: 'resolved' as const }; },
          async close() { return undefined; },
        };
      },
    };
    hostServer.getSessionRegistry().register(hostDriver, { replace: true });
    await hostServer.start();
    cleanups.push(async () => {
      cancelMode = 'clean';
      releaseTurn();
      await hostServer.close();
    });

    const makeRefusingLocalDriver = (): ProviderDriver => ({
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: STANDIN_CAPS,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
      async openSession() {
        throw new Error('Expected runtime-host route, not in-process local driver.');
      },
    });

    const bootHostedBrokerOff = async () => {
      const config = loadConfig({
        repoRoot: root,
        dataDir,
        vaultPath: path.join(root, 'missing-vault'),
        roots: [root],
        providers: { allowManagedSessions: true },
      });
      const ctx = createContext(config, {
        seedReal: false,
        discoverVault: false,
        // Provider broker explicitly OFF (isRustBrokerPid is undefined) while runtimeHost is ON.
        nativeHostFlags: { processHost: false, providerBroker: false, providerV3: true, runtimeHost: true },
        nativeHostsOptions: {
          runtimeHostOptions: {
            dataDir,
            attachExisting: { endpoint, authToken },
          },
          providerV3Options: {
            preferRuntimeHost: true,
            allowPhase0LocalFallback: false,
          },
          skipDefaultV3Drivers: true,
        },
      });
      void ctx.rooms.stop();
      await ctx.nativeHosts!.start();
      ctx.nativeHosts!.providerV3!.registerDriver(makeRefusingLocalDriver(), { replace: true });
      return ctx;
    };

    // --- Part A: fresh hosted turn with providerBroker OFF ---
    const ctx1 = await bootHostedBrokerOff();
    cleanups.push(async () => {
      cancelMode = 'clean';
      releaseTurn();
      await ctx1.agents.managed?.shutdown().catch(() => undefined);
      await ctx1.nativeHosts?.stop().catch(() => undefined);
    });
    const managed1 = ctx1.agents.managed!;
    const sess = managed1.create({
      idempotencyKey: 's10-fix1-hosted-sess',
      provider: 'claude',
      title: 'S10 Fix 1 Hosted',
      config: {
        model: 'claude-sonnet-4-5',
        policy: 'workspace',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    const sent = await managed1.send(sess.id, {
      idempotencyKey: 's10-fix1-hosted-send',
      text: 'Long running hosted turn',
    });
    await turnStarted;

    const liveEntry1 = (managed1 as unknown as ManagedInternals).handles.get(sent.id);
    expect(liveEntry1).toBeDefined();
    const handle1 = liveEntry1!.handle;
    expect(handle1.isHosted?.()).toBe(true);

    // 1. interrupt({ cooperative: false }) with resourcesReleased: false marks cleanupPending + unknown cleanupCause.
    cancelMode = 'unreleased';
    const intMsg = await handle1.interrupt({ cooperative: false });
    expect(intMsg).toContain('Hosted descendants still running');
    expect(handle1.cleanupCause?.()).toBe('unknown');
    expect(managed1.snapshot(sess.id).custody?.state).toBe('cleanup-pending');

    // 2. endOwned() with resourcesReleased: false MUST throw (never swallow when broker is OFF + hosted is ON).
    await expect(handle1.endOwned!()).rejects.toThrow(/Hosted descendants still running/i);

    // 3. endOwned() and interrupt({ cooperative: false }) when forceStop throws MUST propagate error & keep cleanup-pending.
    cancelMode = 'throw';
    await expect(handle1.endOwned!()).rejects.toThrow(/forced-stop transport error/i);
    await expect(handle1.interrupt({ cooperative: false })).rejects.toThrow(/forced-stop transport error/i);
    expect(handle1.cleanupCause?.()).toBe('unknown');
    expect(managed1.snapshot(sess.id).custody?.state).toBe('cleanup-pending');

    // 4. close() with resourcesReleased: false or thrown forceStop MUST record cleanup-pending & throw.
    cancelMode = 'unreleased';
    await expect(handle1.close()).rejects.toThrow(/Hosted descendants still running/i);
    cancelMode = 'throw';
    await expect(handle1.close()).rejects.toThrow(/forced-stop transport error/i);
    expect(handle1.cleanupCause?.()).toBe('unknown');
    expect(managed1.snapshot(sess.id).custody?.state).toBe('cleanup-pending');

    // --- Part B: reattached hosted turn with providerBroker OFF ---
    await managed1.shutdown({ preserveHosted: true });
    ctx1.nativeHosts!.runtimeHostClient!.disconnect();
    await ctx1.nativeHosts!.stop({ preserveHosts: true });

    const ctx2 = await bootHostedBrokerOff();
    cleanups.push(async () => {
      cancelMode = 'clean';
      releaseTurn();
      await ctx2.agents.managed?.shutdown().catch(() => undefined);
      await ctx2.nativeHosts?.stop().catch(() => undefined);
    });
    const managed2 = ctx2.agents.managed!;
    const reattached = await managed2.reattachHostedTurns();
    expect(reattached.reattached).toBeGreaterThanOrEqual(1);

    const liveEntry2 = (managed2 as unknown as ManagedInternals).handles.get(sent.id);
    expect(liveEntry2).toBeDefined();
    const handle2 = liveEntry2!.handle;
    expect(handle2.isHosted?.()).toBe(true);

    cancelMode = 'unreleased';
    await expect(handle2.endOwned!()).rejects.toThrow(/Hosted descendants still running/i);
    expect(handle2.cleanupCause?.()).toBe('unknown');
    await expect(handle2.close()).rejects.toThrow(/Hosted descendants still running/i);
    cancelMode = 'throw';
    await expect(handle2.close()).rejects.toThrow(/forced-stop transport error/i);
    expect(handle2.cleanupCause?.()).toBe('unknown');

    cancelMode = 'clean';
    releaseTurn();
    await handle2.done;
    await managed2.shutdown({ preserveHosted: true });
    ctx2.nativeHosts!.runtimeHostClient!.disconnect();
    await ctx2.nativeHosts!.stop({ preserveHosts: true });

    // --- Part C: control — non-hosted in-process turn with broker OFF keeps legacy catch-ignore on endOwned ---
    const localDataDir = path.join(root, 'data-local');
    fs.mkdirSync(localDataDir, { recursive: true });
    let releaseLocal!: () => void;
    let markLocalStarted!: () => void;
    const localGate = new Promise<void>((r) => { releaseLocal = r; });
    const localStarted = new Promise<void>((r) => { markLocalStarted = r; });

    const localDriver: ProviderDriver = {
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: STANDIN_CAPS,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          lifecycle: 'persistent',
          visibility: spec.visibility,
          capabilities: STANDIN_CAPS,
          async dispatchTurn(input: ProviderTurnInput, sink: ProviderTurnSink) {
            sink.emit({ kind: 'identified', nativeId: 'native-s10-local' });
            sink.emit({ kind: 'acknowledged', nativeTurnId: `nt-${input.operationId}` });
            markLocalStarted();
            await localGate;
            return {
              operationId: input.operationId,
              state: 'interrupted',
              nativeTurnId: `nt-${input.operationId}`,
              text: '',
              executionEnded: true,
              resourceState: 'resources_released',
            };
          },
          async cancelTurn() {
            throw new Error('Legacy local forceStop error');
          },
          async respondControl() { return { accepted: true, state: 'resolved' as const }; },
          async close() { return undefined; },
        };
      },
    };

    const ctxLocal = createContext(
      loadConfig({
        repoRoot: root,
        dataDir: localDataDir,
        vaultPath: path.join(root, 'missing-vault'),
        roots: [root],
        providers: { allowManagedSessions: true },
      }),
      {
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { processHost: false, providerBroker: false, providerV3: true, runtimeHost: false },
        nativeHostsOptions: {
          providerV3Options: { preferRuntimeHost: false },
          skipDefaultV3Drivers: true,
        },
      },
    );
    void ctxLocal.rooms.stop();
    await ctxLocal.nativeHosts!.start();
    ctxLocal.nativeHosts!.providerV3!.registerDriver(localDriver, { replace: true });
    cleanups.push(async () => {
      releaseLocal();
      await ctxLocal.agents.managed?.shutdown().catch(() => undefined);
      await ctxLocal.nativeHosts?.stop().catch(() => undefined);
    });

    const managedLocal = ctxLocal.agents.managed!;
    const localSess = managedLocal.create({
      idempotencyKey: 's10-fix1-local-sess',
      provider: 'claude',
      title: 'S10 Fix 1 Local',
      config: {
        model: 'claude-sonnet-4-5',
        policy: 'workspace',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    const localSent = await managedLocal.send(localSess.id, {
      idempotencyKey: 's10-fix1-local-send',
      text: 'In-process local turn',
    });
    await localStarted;

    const localHandle = (managedLocal as unknown as ManagedInternals).handles.get(localSent.id)!.handle;
    expect(localHandle.isHosted?.()).toBe(false);
    // Legacy non-broker, non-hosted path still swallows forceStop rejection in endOwned.
    await expect(localHandle.endOwned!()).resolves.toBeUndefined();
    releaseLocal();
    await localHandle.done;
  }, 45_000);

  it.skipIf(!IS_WIN32)('Fix 2: scripts/launch-v2.ps1 -Detached -DryRun forwards LATTICE_NATIVE_HOSTS=off into args and env while honoring explicit per-host overrides', () => {
    const powershellExe = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'launch-v2.ps1');
    const worldRoot = mkTemp('lattice-s10-fix2-');
    const fakeHome = path.join(worldRoot, 'home');
    const fakeLocalApp = path.join(fakeHome, 'AppData', 'Local');
    const fakeAppData = path.join(fakeHome, 'AppData', 'Roaming');
    const fakeRepo = path.join(worldRoot, 'isolated-copy');
    const fakeLocalDir = path.join(fakeLocalApp, 'Lattice Aspect');
    const fakeDataDir = path.join(fakeLocalDir, 'data');
    const fakeBackupsDir = path.join(fakeLocalDir, 'backups');
    for (const d of [fakeHome, fakeLocalApp, fakeAppData, fakeRepo, fakeLocalDir, fakeDataDir, fakeBackupsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(fakeRepo, 'package.json'), JSON.stringify({ name: 'agentic-os', version: '0.1.0' }), 'utf8');

    const runDryRun = (extraEnv: Record<string, string | undefined>): { args: string[]; env: Record<string, string> } => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        USERPROFILE: fakeHome,
        HOME: fakeHome,
        LOCALAPPDATA: fakeLocalApp,
        APPDATA: fakeAppData,
      };
      for (const k of [
        'LATTICE_NATIVE_HOSTS',
        'LATTICE_NATIVE_PROCESS_HOST',
        'LATTICE_NATIVE_TERMINAL_HOST',
        'LATTICE_NATIVE_WATCHER',
        'LATTICE_NATIVE_PROVIDER_BROKER',
        'LATTICE_NATIVE_RUNTIME_HOST',
        'LATTICE_NATIVE_RUNTIME_HOST_ROUTE',
        'LATTICE_NATIVE_PROVIDER_V3',
        'LATTICE_NATIVE_AGENTS_SQLITE',
        'LATTICE_NATIVE_ROOMS_SQLITE',
      ]) {
        delete env[k];
      }
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      const stdout = execFileSync(
        powershellExe,
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
          '-Repo',
          fakeRepo,
          '-LocalDir',
          fakeLocalDir,
          '-DataDir',
          fakeDataDir,
          '-BackupsDir',
          fakeBackupsDir,
          '-Detached',
          '-DryRun',
        ],
        { encoding: 'utf8', env, windowsHide: true, timeout: 30_000 },
      );
      return JSON.parse(stdout) as { args: string[]; env: Record<string, string> };
    };

    // Case 1: master opt-out LATTICE_NATIVE_HOSTS=off forwards all 5 --no-* CLI flags and off env entries.
    const masterOff = runDryRun({ LATTICE_NATIVE_HOSTS: 'off' });
    expect(masterOff.args).toEqual(expect.arrayContaining([
      '--no-process-host',
      '--no-terminal-host',
      '--no-fs-watch',
      '--no-provider-broker',
      '--no-runtime-host',
    ]));
    expect(masterOff.env.LATTICE_NATIVE_HOSTS).toBe('off');
    expect(masterOff.env.LATTICE_NATIVE_PROCESS_HOST).toBe('off');
    expect(masterOff.env.LATTICE_NATIVE_TERMINAL_HOST).toBe('off');
    expect(masterOff.env.LATTICE_NATIVE_WATCHER).toBe('off');
    expect(masterOff.env.LATTICE_NATIVE_PROVIDER_BROKER).toBe('off');
    expect(masterOff.env.LATTICE_NATIVE_RUNTIME_HOST).toBe('off');

    // Case 2: master opt-out with explicit per-host override keeps the override ON and the rest OFF.
    const partialOverride = runDryRun({
      LATTICE_NATIVE_HOSTS: 'off',
      LATTICE_NATIVE_PROVIDER_BROKER: 'on',
    });
    expect(partialOverride.args).toContain('--provider-broker');
    expect(partialOverride.args).not.toContain('--no-provider-broker');
    expect(partialOverride.args).toEqual(expect.arrayContaining([
      '--no-process-host',
      '--no-terminal-host',
      '--no-fs-watch',
      '--no-runtime-host',
    ]));
    expect(partialOverride.env.LATTICE_NATIVE_HOSTS).toBe('off');
    expect(partialOverride.env.LATTICE_NATIVE_PROVIDER_BROKER).toBe('on');
    expect(partialOverride.env.LATTICE_NATIVE_WATCHER).toBe('off');
    expect(partialOverride.env.LATTICE_NATIVE_RUNTIME_HOST).toBe('off');

    // Case 3: default unset LATTICE_NATIVE_HOSTS emits no extra opt-out flags.
    const defaultRun = runDryRun({});
    expect(defaultRun.args).not.toContain('--no-process-host');
    expect(defaultRun.args).not.toContain('--no-terminal-host');
    expect(defaultRun.args).not.toContain('--no-fs-watch');
    expect(defaultRun.args).not.toContain('--no-provider-broker');
    expect(defaultRun.args).not.toContain('--no-runtime-host');
    expect(defaultRun.env.LATTICE_NATIVE_HOSTS).toBeUndefined();
  });

  it.skipIf(!IS_WIN32)('Aura Section 39: scripts/launch-v2.ps1 refuses -Detached combined with -AgentsSqliteOn/-AgentsSqliteOff/-RoomsSqliteOn/-RoomsSqliteOff while allowing interactive launch', () => {
    const powershellExe = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'launch-v2.ps1');
    const worldRoot = mkTemp('lattice-s39-detached-auth-');
    const fakeHome = path.join(worldRoot, 'home');
    const fakeLocalApp = path.join(fakeHome, 'AppData', 'Local');
    const fakeAppData = path.join(fakeHome, 'AppData', 'Roaming');
    const fakeRepo = path.join(worldRoot, 'isolated-copy');
    const fakeLocalDir = path.join(fakeLocalApp, 'Lattice Aspect');
    const fakeDataDir = path.join(fakeLocalDir, 'data');
    const fakeBackupsDir = path.join(fakeLocalDir, 'backups');
    for (const d of [fakeHome, fakeLocalApp, fakeAppData, fakeRepo, fakeLocalDir, fakeDataDir, fakeBackupsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(fakeRepo, 'package.json'), JSON.stringify({ name: 'agentic-os', version: '0.1.0' }), 'utf8');

    const cleanEnv: NodeJS.ProcessEnv = {
      ...process.env,
      USERPROFILE: fakeHome,
      HOME: fakeHome,
      LOCALAPPDATA: fakeLocalApp,
      APPDATA: fakeAppData,
    };
    delete cleanEnv.LATTICE_NATIVE_AGENTS_SQLITE;
    delete cleanEnv.LATTICE_NATIVE_ROOMS_SQLITE;

    const runLaunch = (extraArgs: string[]) => spawnSync(
      powershellExe,
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-Repo',
        fakeRepo,
        '-LocalDir',
        fakeLocalDir,
        '-DataDir',
        fakeDataDir,
        '-BackupsDir',
        fakeBackupsDir,
        '-DryRun',
        ...extraArgs,
      ],
      { encoding: 'utf8', env: cleanEnv, windowsHide: true, timeout: 30_000 },
    );

    // APPDATA here equals the default roaming directory. Each protected root still needs a separate check.
    for (const [folder, reason] of [
      [path.join(fakeAppData, 'Agentic OS'), /overlaps v1 folder/i],
      [path.join(fakeAppData, 'Lattice Aspect v2'), /overlaps .*Lattice Aspect v2 folder/i],
      [path.join(fakeLocalApp, 'Lattice Aspect v2', 'child'), /overlaps .*Lattice Aspect v2 folder/i],
      [fakeAppData, /overlaps v1 folder/i],
    ] as const) {
      const collision = runLaunch(['-Profile', folder]);
      expect(collision.status, folder).toBe(2);
      expect(collision.stderr, folder).toMatch(reason);
    }
    const current = runLaunch(['-Profile', path.join(fakeAppData, 'Lattice Aspect')]);
    expect(current.status, current.stderr).toBe(0);

    for (const sw of ['-AgentsSqliteOn', '-AgentsSqliteOff', '-RoomsSqliteOn', '-RoomsSqliteOff']) {
      const detached = runLaunch(['-Detached', sw]);
      expect(detached.status, `-Detached ${sw}`).toBe(2);
      expect(detached.stderr, `-Detached ${sw}`).toContain('Refused:');
      expect(detached.stderr, `-Detached ${sw}`).toMatch(/Explorer detached launches/i);
      expect(detached.stderr, `-Detached ${sw}`).toMatch(/without -Detached/i);

      const interactive = runLaunch([sw]);
      expect(interactive.status, `interactive ${sw}: ${interactive.stderr}`).toBe(0);
      const parsed = JSON.parse(interactive.stdout.trim()) as { ok: boolean; detached: boolean; env: Record<string, string> };
      expect(parsed.ok).toBe(true);
      expect(parsed.detached).toBe(false);
    }
  }, 60_000);

  it('Fix 3: getRuntimeHostRoutingSnapshot stops reporting healthy runtime-host sessions after runtime-host death and sanitizes unavailable detail', async () => {
    const root = mkTemp('lattice-s10-fix3-');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(journalDir, { recursive: true });

    const endpoint = createLocalIpcEndpoint('lattice-s10-fix3');
    const authToken = 'e'.repeat(64);

    const hostServer = new RuntimeHostServer({
      journalDir,
      endpoint,
      authToken,
      defaultDriversFailClosed: false,
    });
    const hostDriver: ProviderDriver = {
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: STANDIN_CAPS,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          lifecycle: 'persistent',
          visibility: spec.visibility,
          capabilities: STANDIN_CAPS,
          async dispatchTurn(input) {
            return {
              operationId: input.operationId,
              state: 'finished',
              text: 'ok',
              executionEnded: true,
              resourceState: 'resources_released',
            };
          },
          async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
          async respondControl() { return { accepted: true, state: 'resolved' as const }; },
          async close() { return undefined; },
        };
      },
    };
    hostServer.getSessionRegistry().register(hostDriver, { replace: true });
    await hostServer.start();
    cleanups.push(() => hostServer.close());

    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      providers: { allowManagedSessions: true },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: false, providerBroker: false, providerV3: true, runtimeHost: true },
      nativeHostsOptions: {
        runtimeHostOptions: {
          dataDir,
          attachExisting: { endpoint, authToken },
        },
        providerV3Options: {
          preferRuntimeHost: true,
          allowPhase0LocalFallback: false,
        },
        skipDefaultV3Drivers: true,
      },
    });
    void ctx.rooms.stop();
    await ctx.nativeHosts!.start();
    cleanups.push(async () => {
      await ctx.agents.managed?.shutdown().catch(() => undefined);
      await ctx.nativeHosts?.stop().catch(() => undefined);
    });

    const facade = ctx.nativeHosts!.providerV3!;
    await facade.openOrResume({
      sessionId: 's10-fix3-sess-1',
      provider: 'claude',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
      purpose: 'user-conversation',
    });

    // While host is alive: healthy hosted count and reason: 'runtime-host'.
    const aliveSnap = facade.getRuntimeHostRoutingSnapshot();
    expect(aliveSnap.hostedSessionCount).toBe(1);
    expect(aliveSnap.sessions).toEqual([
      {
        sessionId: 's10-fix3-sess-1',
        provider: 'claude',
        route: 'runtime-host',
        inProcessFallback: false,
        reason: 'runtime-host',
      },
    ]);

    // Real host death: disconnect client and close host server.
    ctx.nativeHosts!.runtimeHostClient!.disconnect();
    await hostServer.close();

    const deadSnap = facade.getRuntimeHostRoutingSnapshot();
    expect(deadSnap.hostedSessionCount).toBe(0);
    expect(deadSnap.sessions).toHaveLength(1);
    expect(deadSnap.sessions[0]!.sessionId).toBe('s10-fix3-sess-1');
    expect(deadSnap.sessions[0]!.route).toBe('runtime-host');
    expect(deadSnap.sessions[0]!.inProcessFallback).toBe(false);
    expect(deadSnap.sessions[0]!.reason).toBe('runtime-host-unavailable');
    expect(deadSnap.sessions[0]!.detail).toBeTruthy();

    // Unavailable detail must sanitize secrets and raw paths.
    const spy = vi.spyOn(ctx.nativeHosts!.managedRuntimeAdapter!, 'availability').mockReturnValue({
      available: false,
      reason: 'Runtime host crashed with secret sk-ant-api03-123456789012345678901234567890 at C:\\Temp\\secret.log',
    });
    const scrubbedSnap = facade.getRuntimeHostRoutingSnapshot();
    expect(scrubbedSnap.hostedSessionCount).toBe(0);
    expect(scrubbedSnap.sessions[0]!.reason).toBe('runtime-host-unavailable');
    expect(scrubbedSnap.sessions[0]!.detail).not.toContain('sk-ant-api03-123456789012345678901234567890');
    expect(scrubbedSnap.sessions[0]!.detail).not.toContain('C:\\Temp\\secret.log');

    // When host availability recovers, row transitions back to healthy runtime-host.
    spy.mockReturnValue({ available: true });
    const recoveredSnap = facade.getRuntimeHostRoutingSnapshot();
    expect(recoveredSnap.hostedSessionCount).toBe(1);
    expect(recoveredSnap.sessions[0]!.reason).toBe('runtime-host');
    expect(recoveredSnap.sessions[0]!.detail).toBeUndefined();
  }, 30_000);
});
