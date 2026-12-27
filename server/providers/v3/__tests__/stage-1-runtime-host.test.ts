import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OwnedProcessIdentity } from '../../../../shared/unified.js';
import { inspectWindowsProcess, type ProcessObservation } from '../../../agents/managed/windows-process.js';
import { createContext, type AppContext } from '../../../app.js';
import { loadConfig } from '../../../config.js';
import { pageCookieName, readPageKey } from '../../../lib/page-key.js';
import { isRuntimeHostRoutingEnabled, readNativeHostFlags } from '../../../native-hosts/flags.js';
import { NativeHostsManager, type NativeHostsStatus } from '../../../native-hosts/manager.js';
import { readAndVerifyHostDescriptor, runtimeHostDescriptorPath } from '../../../runtime-host/host-descriptor.js';
import { startServer } from '../../../start.js';
import { SendLedger } from '../ledger.js';
import type { ProviderDriver } from '../types.js';
// @ts-expect-error plain ESM stand-in helper outside server tsconfig
import { writeStandinC1Providers } from '../../../../scripts/live-checks/standin-c1-providers.mjs';
// @ts-expect-error plain ESM live-check helper outside server tsconfig
import { buildProviderConfig } from '../../../../scripts/live-checks/live-check-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..');

interface TrackedProcessEntry {
  readonly identity: OwnedProcessIdentity;
  readonly fixtureDir?: string;
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const trackedProcesses: TrackedProcessEntry[] = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

type ProcessInspector = (pid: number, expected?: OwnedProcessIdentity, end?: boolean) => Promise<ProcessObservation>;
type ObservedExactState = 'alive' | 'gone' | 'reused' | 'inaccessible';

function isValidVerifiedIdentity(id: Partial<OwnedProcessIdentity> | undefined): id is OwnedProcessIdentity {
  return Boolean(
    id
    && typeof id.pid === 'number'
    && Number.isSafeInteger(id.pid)
    && id.pid > 0
    && typeof id.createdAt === 'string'
    && /^\d{1,20}$/.test(id.createdAt)
    && typeof id.executable === 'string'
    && path.win32.isAbsolute(id.executable),
  );
}

async function captureRequiredIdentity(
  pid: number,
  inspector: ProcessInspector = inspectWindowsProcess,
): Promise<OwnedProcessIdentity> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`Invalid PID for verified process identity capture: ${pid}`);
  }
  const obs = await inspector(pid, undefined, false);
  if (obs.state !== 'same' || !isValidVerifiedIdentity(obs.identity) || obs.identity.pid !== pid) {
    throw new Error(
      `Failed to capture required verified process identity for PID ${pid}: state=${obs.state}${obs.detail ? ` (${obs.detail})` : ''}`,
    );
  }
  return obs.identity;
}

async function observeExactProcess(
  identity: Partial<OwnedProcessIdentity>,
  inspector: ProcessInspector = inspectWindowsProcess,
): Promise<ObservedExactState> {
  if (!isValidVerifiedIdentity(identity)) {
    return 'inaccessible';
  }
  try {
    const obs = await inspector(identity.pid, identity, false);
    if (obs.state === 'same') return 'alive';
    if (obs.state === 'gone') return 'gone';
    if (obs.state === 'reused') return 'reused';
    return 'inaccessible';
  } catch {
    return 'inaccessible';
  }
}

async function waitForVerifiedProcessGone(
  identity: Partial<OwnedProcessIdentity>,
  timeoutMs: number,
  inspector: ProcessInspector = inspectWindowsProcess,
  pollIntervalMs = 150,
): Promise<{ readonly ok: boolean; readonly state: ObservedExactState }> {
  if (!isValidVerifiedIdentity(identity)) {
    return { ok: false, state: 'inaccessible' };
  }
  const deadline = Date.now() + timeoutMs;
  let lastState: ObservedExactState = 'inaccessible';
  while (true) {
    lastState = await observeExactProcess(identity, inspector);
    if (lastState === 'gone' || lastState === 'reused') {
      return { ok: true, state: lastState };
    }
    if (Date.now() >= deadline) {
      return { ok: false, state: lastState };
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}

async function killVerifiedProcessOnly(
  identity: Partial<OwnedProcessIdentity>,
  inspector: ProcessInspector = inspectWindowsProcess,
  timeoutMs = 5_000,
): Promise<{ readonly ok: boolean; readonly state: ObservedExactState }> {
  if (!isValidVerifiedIdentity(identity)) {
    return { ok: false, state: 'inaccessible' };
  }
  const pre = await observeExactProcess(identity, inspector);
  if (pre === 'gone' || pre === 'reused') {
    return { ok: true, state: pre };
  }
  if (pre === 'inaccessible') {
    return { ok: false, state: 'inaccessible' };
  }
  let obs: ProcessObservation;
  try {
    obs = await inspector(identity.pid, identity, true);
  } catch {
    return { ok: false, state: 'inaccessible' };
  }
  if (obs.state === 'gone' || obs.state === 'reused') {
    return { ok: true, state: obs.state };
  }
  if (obs.state === 'inaccessible') {
    return { ok: false, state: 'inaccessible' };
  }
  return await waitForVerifiedProcessGone(identity, timeoutMs, inspector);
}

function makeSimpleLocalDriver(): ProviderDriver {
  return {
    id: 'codex',
    lifecycle: 'persistent',
    capabilities: {
      streaming: true,
      cooperativeStop: true,
      interactiveApprovals: false,
      interactiveQuestions: false,
      hostTools: false,
      mcpGating: false,
      mcpReadOnly: false,
      attachments: false,
      directImages: false,
      toolPictures: false,
      nativeTitleSync: false,
      ephemeralHelperMode: false,
      backgroundTasks: false,
      subagents: false,
      fork: false,
      rewind: false,
      compact: false,
      confinementModes: ['project-restricted'],
    },
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        provider: 'codex',
        lifecycle: 'persistent',
        visibility: spec.visibility,
        capabilities: this.capabilities,
        async dispatchTurn(input) {
          return {
            operationId: input.operationId,
            resultState: 'succeeded',
            executionState: 'execution_ended',
            resourceState: 'resources_released',
            text: `local:${input.text}`,
          };
        },
        async cancelTurn() {
          return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
        },
        async close() {},
      };
    },
  };
}

function writeInstrumentedStandinClaude(binDir: string, traceFile: string): { readonly claudeCmd: string; readonly claudeEntry: string } {
  const standins = writeStandinC1Providers(binDir) as { readonly claudeCmd: string; readonly claudeEntry: string };
  const original = fs.readFileSync(standins.claudeEntry, 'utf8');
  const hook = [
    `const __TRACE_FILE = ${JSON.stringify(traceFile)};`,
    'function __recordTurnStart(said) {',
    '  try {',
    '    fs.appendFileSync(__TRACE_FILE, JSON.stringify({ pid: process.pid, ppid: process.ppid, at: new Date().toISOString(), said }) + "\\n", "utf8");',
    '  } catch { /* ignore */ }',
    '}',
  ].join('\n');
  const patched = original.replace(
    'async function runTurn(uuid, said) {',
    `${hook}\nasync function runTurn(uuid, said) {\n  __recordTurnStart(said);`,
  );
  if (patched === original) {
    throw new Error('Failed to instrument standin-claude.mjs runTurn hook.');
  }
  fs.writeFileSync(standins.claudeEntry, patched, 'utf8');
  return { claudeCmd: standins.claudeCmd, claudeEntry: standins.claudeEntry };
}

function readTraceRecords(traceFile: string): Array<{ readonly pid: number; readonly ppid: number; readonly at: string; readonly said: string }> {
  if (!fs.existsSync(traceFile)) return [];
  const raw = fs.readFileSync(traceFile, 'utf8').trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { pid: number; ppid: number; at: string; said: string });
}

interface UnresolvedProcessTeardown {
  readonly identity: OwnedProcessIdentity;
  readonly fixtureDir?: string;
  readonly state: 'alive' | 'inaccessible' | 'error';
  readonly detail?: string;
}

interface VerifiedFixtureTeardownResult {
  readonly unresolved: readonly UnresolvedProcessTeardown[];
  readonly preservedDirs: readonly string[];
  readonly removedDirs: readonly string[];
  readonly cleanupErrors: readonly string[];
}

type VerifiedProcessKiller = (
  identity: Partial<OwnedProcessIdentity>,
) => Promise<{ readonly ok: boolean; readonly state: ObservedExactState }>;

function normalizeFixtureDirKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function runVerifiedFixtureTeardown(options: {
  cleanups: Array<() => Promise<void> | void>;
  trackedProcesses: TrackedProcessEntry[];
  tempDirs: string[];
  killFn?: VerifiedProcessKiller;
  removeDirFn?: (dir: string) => void;
}): Promise<VerifiedFixtureTeardownResult> {
  const {
    cleanups: cleanupList,
    trackedProcesses: trackedList,
    tempDirs: dirList,
    killFn = killVerifiedProcessOnly,
    removeDirFn = (dir: string) => fs.rmSync(dir, { recursive: true, force: true }),
  } = options;

  const cleanupErrors: string[] = [];
  for (const fn of cleanupList.splice(0).reverse()) {
    try {
      await fn();
    } catch (err) {
      cleanupErrors.push(`cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const unresolved: UnresolvedProcessTeardown[] = [];
  for (const entry of trackedList.splice(0).reverse()) {
    try {
      const res = await killFn(entry.identity);
      if (!res.ok || (res.state !== 'gone' && res.state !== 'reused')) {
        const state: 'alive' | 'inaccessible' = res.state === 'alive' ? 'alive' : 'inaccessible';
        unresolved.push({
          identity: entry.identity,
          fixtureDir: entry.fixtureDir,
          state,
          detail: state === 'alive'
            ? 'process remained alive after verified termination attempt'
            : 'process state remained inaccessible (fail-closed)',
        });
      }
    } catch (err) {
      unresolved.push({
        identity: entry.identity,
        fixtureDir: entry.fixtureDir,
        state: 'error',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const retainAllDirs = unresolved.some((u) => !u.fixtureDir || !u.fixtureDir.trim());
  const retainedDirSet = new Set<string>(
    unresolved
      .map((u) => u.fixtureDir?.trim())
      .filter((d): d is string => Boolean(d))
      .map(normalizeFixtureDirKey),
  );

  const preservedDirs: string[] = [];
  const removedDirs: string[] = [];
  for (const dir of dirList.splice(0).reverse()) {
    if (retainAllDirs || retainedDirSet.has(normalizeFixtureDirKey(dir))) {
      preservedDirs.push(dir);
      continue;
    }
    try {
      removeDirFn(dir);
      removedDirs.push(dir);
    } catch (err) {
      cleanupErrors.push(`removeDir(${dir}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (unresolved.length > 0) {
    const unresolvedSummary = unresolved
      .map(
        (u) =>
          `pid=${u.identity.pid} createdAt=${u.identity.createdAt} state=${u.state}${u.detail ? ` detail=${u.detail}` : ''}${u.fixtureDir ? ` fixtureDir=${u.fixtureDir}` : ' fixtureDir=<unspecified>'}`,
      )
      .join('; ');
    const preservedSummary = preservedDirs.length > 0 ? preservedDirs.join(', ') : '<none>';
    const cleanupNote = cleanupErrors.length > 0 ? `; cleanupErrors=[${cleanupErrors.join('; ')}]` : '';
    throw new Error(
      `Verified fixture teardown failed with ${unresolved.length} unresolved tracked process(es): ${unresolvedSummary}. Preserved fixture evidence directories: ${preservedSummary}${cleanupNote}`,
    );
  }

  return { unresolved, preservedDirs, removedDirs, cleanupErrors };
}

afterEach(async () => {
  await runVerifiedFixtureTeardown({ cleanups, trackedProcesses, tempDirs });
});

describe('Stage 1 (Runtime Host / Checkpoint C1): truthful per-session status, build mismatch retirement, orphan self-exit, and off-path isolation', () => {
  it('Must-Hold 4 (4a, 4b, 4c, 4d): status reports ready before any hosted session/turn, live once hosted, partial-in-process-fallback (never bare fallback) when mixed, fallback when all pinned, and sanitized per-session reasons', async () => {
    const root = mkTemp('lattice-s1-mh4-');
    const dataDir = path.join(root, 'data');
    const port = await findFreePort();
    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      port,
    });

    let capturedCtx: AppContext | undefined;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: {
        processHost: true,
        runtimeHost: true,
        providerV3: true,
      },
      nativeHostsOptions: {
        installChannel: 'v2',
        providerV3Options: { preferRuntimeHost: true },
        runtimeHostOptions: { persistAcrossRestart: false },
      },
      contextFactory: (cfg, opts) => {
        capturedCtx = createContext(cfg, opts);
        return capturedCtx;
      },
    });
    cleanups.push(async () => { await service.stop(); });

    const key = readPageKey(dataDir);
    expect(key).toBeTruthy();
    const readStatus = async (): Promise<NativeHostsStatus> => {
      const r = await fetch(`${service.url}/api/native-hosts/status`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(r.status).toBe(200);
      return (await r.json()) as NativeHostsStatus;
    };

    const facade = capturedCtx!.nativeHosts!.providerV3!;
    const adapter = capturedCtx!.nativeHosts!.managedRuntimeAdapter!;
    facade.registerDriver(makeSimpleLocalDriver(), { replace: true });

    // (4a) Boot with 0 hosted sessions/turns -> ready-out-of-process-host, active: false, track 'ready' (NOT live!).
    const bootStatus = await readStatus();
    expect(bootStatus.runtimeHost.enabled).toBe(true);
    expect(bootStatus.runtimeHost.standbyReady).toBe(true);
    expect(bootStatus.runtimeHost.active).toBe(false);
    expect(bootStatus.runtimeHost.routing).toBe('ready-out-of-process-host');
    expect(bootStatus.runtimeHost.hostedSessionCount).toBe(0);
    expect(bootStatus.runtimeHost.hostedTurnsStarted).toBe(0);
    expect(bootStatus.runtimeHost.inProcessSessionCount).toBe(0);
    expect(bootStatus.runtimeHost.inProcessFallbackSessions).toBe(0);
    expect(bootStatus.runtimeHost.sessions).toEqual([]);
    expect(bootStatus.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('ready');

    // Opening an explicit local-driver session keeps status in ready-out-of-process-host and records reason 'explicit-local-driver'.
    const explicitLocal = await facade.openOrResume({
      sessionId: 'sess-explicit-local-1',
      provider: 'codex',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
      route: 'local-driver',
    });
    expect(explicitLocal.route).toBe('local-driver');

    const withExplicitLocal = await readStatus();
    expect(withExplicitLocal.runtimeHost.active).toBe(false);
    expect(withExplicitLocal.runtimeHost.routing).toBe('ready-out-of-process-host');
    expect(withExplicitLocal.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('ready');
    expect(withExplicitLocal.runtimeHost.hostedSessionCount).toBe(0);
    expect(withExplicitLocal.runtimeHost.inProcessSessionCount).toBe(1);
    expect(withExplicitLocal.runtimeHost.inProcessFallbackSessions).toBe(0);
    expect(withExplicitLocal.runtimeHost.sessions).toEqual([
      expect.objectContaining({
        sessionId: 'sess-explicit-local-1',
        route: 'local-driver',
        inProcessFallback: false,
        reason: 'explicit-local-driver',
      }),
    ]);

    // (4b) Open a hosted session -> live-out-of-process-host, active: true, track 'live-in-v2'.
    const hosted = await facade.openOrResume({
      sessionId: 'sess-hosted-b',
      provider: 'codex',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    expect(hosted.route).toBe('runtime-host');

    const liveStatus = await readStatus();
    expect(liveStatus.runtimeHost.active).toBe(true);
    expect(liveStatus.runtimeHost.routing).toBe('live-out-of-process-host');
    expect(liveStatus.runtimeHost.hostedSessionCount).toBe(1);
    expect(liveStatus.runtimeHost.inProcessFallbackSessions).toBe(0);
    expect(liveStatus.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('live-in-v2');
    expect(liveStatus.runtimeHost.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: 'sess-hosted-b',
          route: 'runtime-host',
          inProcessFallback: false,
          reason: 'runtime-host',
        }),
        expect.objectContaining({
          sessionId: 'sess-explicit-local-1',
          route: 'local-driver',
          inProcessFallback: false,
          reason: 'explicit-local-driver',
        }),
      ]),
    );

    // (4c & 4d) Simulate outage with raw path/PID/ppid/pipe/UNC/file URI/socket/secret in availability reason -> Session A falls back in-process.
    const rawSecret = 'sk-ant-api03-1234567890abcdefghijklmnop';
    const rawPipe = '\\\\.\\pipe\\lattice-test';
    const rawPathWin = 'D:\\secret\\bar.js';
    const rawPathFwd = 'C:/Dev/project/foo.ts';
    const rawFileUri = 'file:///C:/Dev/app/index.ts';
    const rawUnc = '\\\\server\\share\\file';
    const rawSock = '/tmp/foo.sock';
    const rawPosix = '/home/alice/x';
    const origAvail = adapter.availability.bind(adapter);
    adapter.availability = () => ({
      available: false,
      mode: 'fallback',
      reason: `ppid=4242 PPID: 888 parentPid=111 pid=9999 brokerPid=777 brokerPid 778 hostPid=555 ${rawPathFwd} ${rawPathWin} ${rawFileUri} ${rawUnc} ${rawPipe} ${rawSock} ${rawPosix} authToken=secret-xyz ${rawSecret}`,
    });

    const fallbackSess = await facade.openOrResume({
      sessionId: 'sess-fallback-a',
      provider: 'codex',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    expect(fallbackSess.route).toBe('local-driver');

    // Host recovers while BOTH Session B (hosted) and Session A (pinned in-process fallback) are open.
    adapter.availability = origAvail;

    const mixedStatus = await readStatus();
    expect(mixedStatus.runtimeHost.active).toBe(true);
    expect(mixedStatus.runtimeHost.routing).toBe('partial-in-process-fallback');
    expect(mixedStatus.runtimeHost.hostedSessionCount).toBe(1);
    expect(mixedStatus.runtimeHost.inProcessFallbackSessions).toBe(1);
    const mixedTrack = mixedStatus.tracks.find((t) => t.id === 'A2-runtime-host');
    expect(mixedTrack?.state).toBe('live-in-v2');
    expect(mixedTrack?.state).not.toBe('fallback');
    expect(mixedTrack?.summary).toMatch(/partial/i);
    expect(mixedTrack?.detail).toContain('1 pinned in-process');

    const sessA = mixedStatus.runtimeHost.sessions?.find((s) => s.sessionId === 'sess-fallback-a');
    const sessB = mixedStatus.runtimeHost.sessions?.find((s) => s.sessionId === 'sess-hosted-b');
    expect(sessB).toMatchObject({ sessionId: 'sess-hosted-b', route: 'runtime-host', inProcessFallback: false, reason: 'runtime-host' });
    expect(sessA).toMatchObject({ sessionId: 'sess-fallback-a', route: 'local-driver', inProcessFallback: true, reason: 'runtime-host-unavailable' });
    expect(sessA?.detail).toBeTruthy();

    // Strict sanitization check: zero raw paths, PIDs/PPIDs, pipes, sockets, UNC, file URIs, or secrets anywhere in the serialized status response.
    const serialized = JSON.stringify(mixedStatus);
    for (const forbidden of [
      rawSecret,
      'ppid=4242',
      '4242',
      'PPID: 888',
      '888',
      'parentPid=111',
      '111',
      'pid=9999',
      '9999',
      'brokerPid=777',
      '777',
      'brokerPid 778',
      '778',
      'hostPid=555',
      '555',
      rawPathFwd,
      'C:/Dev/project',
      rawPathWin,
      'D:\\\\secret',
      rawFileUri,
      'file:///C:/Dev',
      '\\\\server\\\\share',
      'lattice-test',
      rawSock,
      'foo.sock',
      rawPosix,
      '/home/alice',
      'secret-xyz',
    ]) {
      expect(serialized, `must scrub ${forbidden}`).not.toContain(forbidden);
    }

    // Closing hosted Session B leaves ONLY pinned fallback Session A (0 hosted, 1 fallback) -> truthful bare 'fallback' with singular grammar.
    await facade.closeSession('sess-hosted-b', 'test close hosted');
    const allFallbackStatus = await readStatus();
    expect(allFallbackStatus.runtimeHost.active).toBe(false);
    expect(allFallbackStatus.runtimeHost.routing).toBe('fallback');
    expect(allFallbackStatus.runtimeHost.hostedSessionCount).toBe(0);
    expect(allFallbackStatus.runtimeHost.inProcessFallbackSessions).toBe(1);
    const allFallbackTrack = allFallbackStatus.tracks.find((t) => t.id === 'A2-runtime-host');
    expect(allFallbackTrack?.state).toBe('fallback');
    expect(allFallbackTrack?.summary).toContain('all 1 active session remains pinned in-process from fallback');

    await facade.closeSession('sess-fallback-a', 'test cleanup');
    await facade.closeSession('sess-explicit-local-1', 'test cleanup');

    // Sanitizer non-corruption check: harmless https://, http://, and ws:// URLs MUST survive intact.
    adapter.availability = () => ({
      available: false,
      mode: 'fallback',
      reason: 'See https://example.com/docs or http://127.0.0.1:4891/api/health and ws://127.0.0.1:4891',
    });
    await facade.openOrResume({
      sessionId: 'sess-fallback-urls',
      provider: 'codex',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    adapter.availability = origAvail;
    const urlStatus = await readStatus();
    const urlSess = urlStatus.runtimeHost.sessions?.find((s) => s.sessionId === 'sess-fallback-urls');
    expect(urlSess?.detail).toContain('https://example.com/docs');
    expect(urlSess?.detail).toContain('http://127.0.0.1:4891/api/health');
    expect(urlSess?.detail).toContain('ws://127.0.0.1:4891');
    await facade.closeSession('sess-fallback-urls', 'test cleanup');

    // Closed-session after a completed hosted turn: active MUST return to false and routing to ready-out-of-process-host
    // while preserving hostedTurnsStarted >= 1 as a separate historical counter.
    const origDispatch = adapter.dispatchSessionTurn.bind(adapter);
    adapter.dispatchSessionTurn = async (req, opts) => {
      const handle = {
        operationId: req.operationId,
        backend: req.provider,
        sessionId: req.sessionId,
        state: 'completed' as const,
        phase: 'phase1' as const,
        canFallback: false,
        lastSeq: 1,
        result: Promise.resolve({
          operationId: req.operationId,
          backend: req.provider,
          resultState: 'succeeded' as const,
          executionState: 'execution_ended' as const,
          resourceState: 'resources_released' as const,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          lastSeq: 1,
        }),
        onEvent: () => () => undefined,
        stop: async () => ({ stopped: true, executionEnded: true, resourcesReleased: true }),
        respondControl: async () => ({ ok: true, applied: true, alreadyResolved: false, requestId: 'none' }),
        respondApproval: async () => ({ ok: true, applied: true, alreadyResolved: false, requestId: 'none' }),
        respondInput: async () => ({ ok: true, applied: true, alreadyResolved: false, requestId: 'none' }),
        reattach: async () => undefined,
        settleUncertain: () => undefined,
      };
      opts?.onHandle?.(handle);
      return handle;
    };
    try {
      await facade.openOrResume({
        sessionId: 'sess-hosted-closed-after-turn',
        provider: 'codex',
        cwd: root,
        visibility: 'durable',
        confinement: 'project-restricted',
      });
      const hostedTurn = await facade.sendTurn({
        operationId: 'op-hosted-closed-1',
        orderingScope: 'scope-hosted-closed-1',
        sessionId: 'sess-hosted-closed-after-turn',
        fencingEpoch: 1,
        text: 'hello hosted',
      });
      expect(hostedTurn.route).toBe('runtime-host');
      await facade.closeSession('sess-hosted-closed-after-turn', 'turn done');

      const afterClosedTurn = await readStatus();
      expect(afterClosedTurn.runtimeHost.active).toBe(false);
      expect(afterClosedTurn.runtimeHost.routing).toBe('ready-out-of-process-host');
      expect(afterClosedTurn.runtimeHost.hostedSessionCount).toBe(0);
      expect(afterClosedTurn.runtimeHost.activeTurnCount).toBe(0);
      expect(afterClosedTurn.runtimeHost.hostedTurnsStarted).toBeGreaterThanOrEqual(1);
      const closedTrack = afterClosedTurn.tracks.find((t) => t.id === 'A2-runtime-host');
      expect(closedTrack?.state).toBe('ready');
      expect(closedTrack?.summary).toContain('awaiting next hosted session or turn');
      expect(closedTrack?.detail).toContain('1 hosted turn started');
    } finally {
      adapter.dispatchSessionTurn = origDispatch;
    }
  }, 45_000);

  it('Must-Hold 4e: explicit spec.route === "runtime-host" with preferRuntimeHost: false reports live status instead of standby-out-of-process-not-wired', async () => {
    const root = mkTemp('lattice-s1-mh4e-');
    const dataDir = path.join(root, 'data');
    const mgr = new NativeHostsManager({
      dataDir,
      live: true,
      installChannel: 'v1',
      flags: { processHost: true, runtimeHost: true, providerV3: true },
      runtimeHostOptions: { persistAcrossRestart: false },
      providerV3Options: { preferRuntimeHost: false },
    });
    cleanups.push(async () => { await mgr.stop(); });
    await mgr.start();

    const facade = mgr.providerV3!;
    facade.registerDriver(makeSimpleLocalDriver(), { replace: true });
    mgr.bindProviderV3RoutingSummary(() => ({ bound: true, active: false, routing: 'ready-v3-facade' }));

    // Before any explicit hosted session: standby-out-of-process-not-wired.
    const before = mgr.status();
    expect(before.runtimeHost.standbyReady).toBe(true);
    expect(before.runtimeHost.active).toBe(false);
    expect(before.runtimeHost.routing).toBe('standby-out-of-process-not-wired');
    expect(before.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('built-not-live');

    // Default ('auto') session while routing switch is off -> local-driver with reason 'routing-switch-off'.
    await facade.openOrResume({
      sessionId: 'sess-auto-switch-off',
      provider: 'codex',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    const afterAuto = mgr.status();
    expect(afterAuto.runtimeHost.routing).toBe('standby-out-of-process-not-wired');
    expect(afterAuto.runtimeHost.sessions).toEqual([
      expect.objectContaining({
        sessionId: 'sess-auto-switch-off',
        route: 'local-driver',
        inProcessFallback: false,
        reason: 'routing-switch-off',
      }),
    ]);

    // Explicit route: 'runtime-host' opens on host even when preferRuntimeHost is false -> status MUST reflect live hosted session.
    const explicitHosted = await facade.openOrResume({
      sessionId: 'sess-explicit-hosted',
      provider: 'codex',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
      route: 'runtime-host',
    });
    expect(explicitHosted.route).toBe('runtime-host');

    const withExplicitHosted = mgr.status();
    expect(withExplicitHosted.runtimeHost.active).toBe(true);
    expect(withExplicitHosted.runtimeHost.routing).toBe('live-out-of-process-host');
    expect(withExplicitHosted.runtimeHost.hostedSessionCount).toBe(1);
    expect(withExplicitHosted.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('live-behind-switch');
    expect(withExplicitHosted.runtimeHost.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: 'sess-explicit-hosted', route: 'runtime-host', reason: 'runtime-host' }),
        expect.objectContaining({ sessionId: 'sess-auto-switch-off', route: 'local-driver', reason: 'routing-switch-off' }),
      ]),
    );

    // Run a hosted turn on the explicit hosted session, then close it -> MUST return to standby-out-of-process-not-wired with hostedTurnsStarted >= 1.
    const adapter4e = mgr.managedRuntimeAdapter!;
    const origDispatch4e = adapter4e.dispatchSessionTurn.bind(adapter4e);
    adapter4e.dispatchSessionTurn = async (req, opts) => {
      const handle = {
        operationId: req.operationId,
        backend: req.provider,
        sessionId: req.sessionId,
        state: 'completed' as const,
        phase: 'phase1' as const,
        canFallback: false,
        lastSeq: 1,
        result: Promise.resolve({
          operationId: req.operationId,
          backend: req.provider,
          resultState: 'succeeded' as const,
          executionState: 'execution_ended' as const,
          resourceState: 'resources_released' as const,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          lastSeq: 1,
        }),
        onEvent: () => () => undefined,
        stop: async () => ({ stopped: true, executionEnded: true, resourcesReleased: true }),
        respondControl: async () => ({ ok: true, applied: true, alreadyResolved: false, requestId: 'none' }),
        respondApproval: async () => ({ ok: true, applied: true, alreadyResolved: false, requestId: 'none' }),
        respondInput: async () => ({ ok: true, applied: true, alreadyResolved: false, requestId: 'none' }),
        reattach: async () => undefined,
        settleUncertain: () => undefined,
      };
      opts?.onHandle?.(handle);
      return handle;
    };
    try {
      await facade.sendTurn({
        operationId: 'op-explicit-hosted-1',
        orderingScope: 'scope-explicit-hosted-1',
        sessionId: 'sess-explicit-hosted',
        fencingEpoch: 1,
        text: 'hello explicit hosted',
      });
    } finally {
      adapter4e.dispatchSessionTurn = origDispatch4e;
    }

    // Closing the explicit hosted session returns cleanly to standby-out-of-process-not-wired (active: false, hostedTurnsStarted >= 1).
    await facade.closeSession('sess-explicit-hosted', 'done');
    const afterClose = mgr.status();
    expect(afterClose.runtimeHost.active).toBe(false);
    expect(afterClose.runtimeHost.routing).toBe('standby-out-of-process-not-wired');
    expect(afterClose.runtimeHost.hostedSessionCount).toBe(0);
    expect(afterClose.runtimeHost.activeTurnCount).toBe(0);
    expect(afterClose.runtimeHost.hostedTurnsStarted).toBeGreaterThanOrEqual(1);
    expect(afterClose.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('built-not-live');

    await facade.closeSession('sess-auto-switch-off', 'done');
  }, 45_000);

  it('Must-Hold 5: off path spawns 0 runtime-host processes, writes 0 runtime-host.key, keeps exact OFF status shape, routes turns in-process, v1 stays OFF and v2 defaults ON under Stage 1 C2', async () => {
    // Channel default invariants (Stage 1 C2): OFF in v1, ON in v2, reversible via explicit opt-out.
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v1' }).runtimeHost).toBe(false);
    expect(isRuntimeHostRoutingEnabled({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }).runtimeHost).toBe(true);
    expect(isRuntimeHostRoutingEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_RUNTIME_HOST: 'off' }).runtimeHost).toBe(false);
    expect(isRuntimeHostRoutingEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_RUNTIME_HOST: 'off' })).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_RUNTIME_HOST: 'off', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'off' }).runtimeHost).toBe(false);
    expect(isRuntimeHostRoutingEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_RUNTIME_HOST: 'off', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'off' })).toBe(false);

    const root = mkTemp('lattice-s1-mh5-off-');
    const dataDir = path.join(root, 'data');
    const port = await findFreePort();
    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      port,
    });

    let capturedCtx: AppContext | undefined;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: {
        processHost: true,
        providerV3: true,
        runtimeHost: false,
      },
      contextFactory: (cfg, opts) => {
        capturedCtx = createContext(cfg, opts);
        return capturedCtx;
      },
    });
    cleanups.push(async () => { await service.stop(); });

    expect(capturedCtx?.nativeHosts?.runtimeHostClient).toBeUndefined();
    expect(fs.existsSync(runtimeHostDescriptorPath(dataDir))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'native-hosts', 'runtime-journal'))).toBe(false);

    const facade = capturedCtx!.nativeHosts!.providerV3!;
    facade.registerDriver(makeSimpleLocalDriver(), { replace: true });
    const opened = await facade.openOrResume({
      sessionId: 'sess-off-inproc',
      provider: 'codex',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    expect(opened.route).toBe('local-driver');
    const turn = await facade.sendTurn({
      operationId: 'op-off-inproc-1',
      orderingScope: 'scope-off-inproc-1',
      sessionId: 'sess-off-inproc',
      fencingEpoch: 1,
      text: 'ping',
    });
    expect(turn.route).toBe('local-driver');
    expect(turn.result.resultState).toBe('succeeded');

    const key = readPageKey(dataDir);
    const res = await fetch(`${service.url}/api/native-hosts/status`, {
      headers: { cookie: `${pageCookieName(port)}=${key}` },
    });
    expect(res.status).toBe(200);
    const status = (await res.json()) as NativeHostsStatus;

    // Exact verbatim OFF shape (fingerprint invariance: no sessions/counts emitted when off!).
    expect(status.runtimeHost).toEqual({
      enabled: false,
      active: false,
      standbyReady: false,
      inProcess: false,
      survivesServiceRestart: false,
      routing: 'off',
    });
    expect('sessions' in status.runtimeHost).toBe(false);
    const track = status.tracks.find((t) => t.id === 'A2-runtime-host');
    expect(track?.state).toBe('built-not-live');
    expect(track?.summary).toBe(
      'Built, opt-in behind LATTICE_NATIVE_RUNTIME_HOST (Checkpoint C1 remains open); live turns remain on Provider V3 facade.',
    );
    expect(fs.existsSync(runtimeHostDescriptorPath(dataDir))).toBe(false);
  }, 45_000);

  it('Stage 1 C2 live v2: programmatic nativeHostFlags { processHost: false } turns default runtimeHost OFF via server/app.ts envForFlags, and LATTICE_NATIVE_RUNTIME_HOST=off / --no-runtime-host restore exact 80dad64b OFF behavior', async () => {
    const envKeys = [
      'LATTICE_INSTALL_CHANNEL',
      'LATTICE_NATIVE_HOSTS',
      'LATTICE_NATIVE_PROCESS_HOST',
      'LATTICE_NATIVE_RUNTIME_HOST',
      'LATTICE_NATIVE_RUNTIME_HOST_ROUTE',
      'AGENTIC_OS_CLAUDE_PROJECTS',
      'AGENTIC_OS_CODEX_SESSIONS',
      'AGENTIC_OS_CLAUDE_APP_SESSIONS',
      'AGENTIC_OS_CLAUDE_SESSIONS',
      'AGENTIC_OS_ANTIGRAVITY_DIRS',
      'AGENTIC_OS_GROK_SESSIONS',
    ] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const k of envKeys) savedEnv.set(k, process.env[k]);

    const makeIsolatedLiveConfig = async (root: string) => {
      const dataDir = path.join(root, 'data');
      const emptyStores = path.join(root, 'empty-agent-stores');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(emptyStores, { recursive: true });
      process.env.AGENTIC_OS_CLAUDE_PROJECTS = path.join(emptyStores, 'claude-projects');
      process.env.AGENTIC_OS_CODEX_SESSIONS = path.join(emptyStores, 'codex-sessions');
      process.env.AGENTIC_OS_CLAUDE_APP_SESSIONS = path.join(emptyStores, 'claude-app');
      process.env.AGENTIC_OS_CLAUDE_SESSIONS = path.join(emptyStores, 'claude-sessions');
      process.env.AGENTIC_OS_ANTIGRAVITY_DIRS = path.join(emptyStores, 'antigravity');
      process.env.AGENTIC_OS_GROK_SESSIONS = path.join(emptyStores, 'grok-sessions');
      const port = await findFreePort();
      const clientDevPort = await findFreePort();
      const config = loadConfig(
        {
          host: '127.0.0.1',
          port,
          clientDevPort,
          repoRoot: root,
          dataDir,
          vaultPath: path.join(root, 'missing-vault'),
          indexesDir: path.join(root, 'indexes'),
          roots: [root],
          modules: {
            voice: false,
            'voice-talk': false,
            remote: false,
            graph: false,
            canvas: false,
            news: false,
            'local-models': false,
            'local-media': false,
            'mcp-gateway': false,
            previews: false,
            notifications: false,
            activity: false,
            issues: false,
            collaboration: false,
          },
          paths: {
            home: path.join(root, 'fake-home'),
            localDir: path.join(root, 'local'),
            worktrees: path.join(root, 'worktrees'),
            attachments: path.join(root, 'attachments'),
            backups: path.join(root, 'backups'),
            gateway: path.join(root, 'mcp'),
            updateMarker: path.join(root, 'updating.json'),
            issuesInbox: path.join(root, 'issues-inbox'),
          },
        },
        { ownerOnlyData: false },
      );
      return { config, dataDir, port };
    };

    try {
      // 1. Live v2 default (no env overrides): runtimeHost and routing turn ON automatically.
      delete process.env.LATTICE_NATIVE_HOSTS;
      delete process.env.LATTICE_NATIVE_PROCESS_HOST;
      delete process.env.LATTICE_NATIVE_RUNTIME_HOST;
      delete process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE;
      process.env.LATTICE_INSTALL_CHANNEL = 'v2';

      const defaultRoot = mkTemp('lattice-s1-c2-live-default-');
      const def = await makeIsolatedLiveConfig(defaultRoot);
      let defCtx: AppContext | undefined;
      const defService = await startServer({
        config: def.config,
        seedReal: true,
        discoverVault: false,
        contextFactory: (cfg, opts) => {
          defCtx = createContext(cfg, opts);
          return defCtx;
        },
      });
      try {
        expect(defCtx?.nativeHosts?.flags.runtimeHost).toBe(true);
        expect(defCtx?.nativeHosts?.runtimeHostClient).toBeDefined();
        const defStatus = defCtx!.nativeHosts!.status();
        expect(defStatus.runtimeHost.enabled).toBe(true);
        expect(defStatus.runtimeHost.routing).toBe('ready-out-of-process-host');
        expect(defStatus.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('ready');
      } finally {
        await defService.stop();
      }
      expect(fs.existsSync(runtimeHostDescriptorPath(def.dataDir))).toBe(false);

      // 2. Programmatic nativeHostFlags: { processHost: false } on live v2 turns default runtimeHost OFF via server/app.ts envForFlags.
      const procOffRoot = mkTemp('lattice-s1-c2-live-procoff-');
      const procOff = await makeIsolatedLiveConfig(procOffRoot);
      let procOffCtx: AppContext | undefined;
      const procOffService = await startServer({
        config: procOff.config,
        seedReal: true,
        discoverVault: false,
        nativeHostFlags: { processHost: false },
        contextFactory: (cfg, opts) => {
          procOffCtx = createContext(cfg, opts);
          return procOffCtx;
        },
      });
      try {
        expect(procOffCtx?.nativeHosts?.flags.processHost).toBe(false);
        expect(procOffCtx?.nativeHosts?.flags.runtimeHost).toBe(false);
        expect(procOffCtx?.nativeHosts?.runtimeHostClient).toBeUndefined();
        expect(fs.existsSync(runtimeHostDescriptorPath(procOff.dataDir))).toBe(false);
        expect(fs.existsSync(path.join(procOff.dataDir, 'native-hosts', 'runtime-journal'))).toBe(false);
        const st = procOffCtx!.nativeHosts!.status();
        expect(st.runtimeHost).toEqual({
          enabled: false,
          active: false,
          standbyReady: false,
          inProcess: false,
          survivesServiceRestart: false,
          routing: 'off',
        });
        expect('sessions' in st.runtimeHost).toBe(false);
        expect(st.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('built-not-live');
        expect(st.tracks.find((t) => t.id === 'A2-runtime-host')?.summary).toBe(
          'Built, opt-in behind LATTICE_NATIVE_RUNTIME_HOST (Checkpoint C1 remains open); live turns remain on Provider V3 facade.',
        );
      } finally {
        await procOffService.stop();
      }

      // 3. Explicit LATTICE_NATIVE_RUNTIME_HOST=off and --no-runtime-host (sets both RUNTIME_HOST=off & RUNTIME_HOST_ROUTE=off) restore exact 80dad64b OFF behavior on live v2.
      for (const optOut of [
        { label: 'LATTICE_NATIVE_RUNTIME_HOST=off', env: { LATTICE_NATIVE_RUNTIME_HOST: 'off', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: undefined } },
        { label: '--no-runtime-host', env: { LATTICE_NATIVE_RUNTIME_HOST: 'off', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'off' } },
      ] as const) {
        if (optOut.env.LATTICE_NATIVE_RUNTIME_HOST === undefined) delete process.env.LATTICE_NATIVE_RUNTIME_HOST;
        else process.env.LATTICE_NATIVE_RUNTIME_HOST = optOut.env.LATTICE_NATIVE_RUNTIME_HOST;
        if (optOut.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE === undefined) delete process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE;
        else process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE = optOut.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE;

        const optRoot = mkTemp('lattice-s1-c2-live-optout-');
        const optCfg = await makeIsolatedLiveConfig(optRoot);
        let optCtx: AppContext | undefined;
        const optService = await startServer({
          config: optCfg.config,
          seedReal: true,
          discoverVault: false,
          contextFactory: (cfg, opts) => {
            optCtx = createContext(cfg, opts);
            return optCtx;
          },
        });
        try {
          expect(optCtx?.nativeHosts?.flags.runtimeHost, optOut.label).toBe(false);
          expect(optCtx?.nativeHosts?.runtimeHostClient, optOut.label).toBeUndefined();
          expect(fs.existsSync(runtimeHostDescriptorPath(optCfg.dataDir)), optOut.label).toBe(false);
          expect(fs.existsSync(path.join(optCfg.dataDir, 'native-hosts', 'runtime-journal')), optOut.label).toBe(false);
          const st = optCtx!.nativeHosts!.status();
          expect(st.runtimeHost, optOut.label).toEqual({
            enabled: false,
            active: false,
            standbyReady: false,
            inProcess: false,
            survivesServiceRestart: false,
            routing: 'off',
          });
          expect('sessions' in st.runtimeHost, optOut.label).toBe(false);
          const track = st.tracks.find((t) => t.id === 'A2-runtime-host');
          expect(track?.state, optOut.label).toBe('built-not-live');
          expect(track?.summary, optOut.label).toBe(
            'Built, opt-in behind LATTICE_NATIVE_RUNTIME_HOST (Checkpoint C1 remains open); live turns remain on Provider V3 facade.',
          );
        } finally {
          await optService.stop();
        }
      }
    } finally {
      for (const k of envKeys) {
        const prev = savedEnv.get(k);
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    }
  }, 60_000);

  it.skipIf(process.platform !== 'win32')('Must-Hold 2: different buildId across two real startServer() boots retires old host (PID+creationTime gone), settles hosted turn as interrupted/unknown, and never resends', async () => {
    const root = mkTemp('lattice-s1-mh2-build-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const binDir = path.join(root, 'bin');
    const traceFile = path.join(root, 'invocations.ndjson');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'sample.txt'), 'line 1: initial\n', 'utf8');

    const standin = writeInstrumentedStandinClaude(binDir, traceFile);
    const providers = buildProviderConfig({ provider: 'claude', wiringOnly: false }) as Record<string, unknown>;
    providers.claudeBinary = standin.claudeCmd;
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ providers }, null, 2), 'utf8');

    const buildA = 'a'.repeat(64);
    const buildB = 'b'.repeat(64);
    const port1 = await findFreePort();

    let ctx1: AppContext | undefined;
    const config1 = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      port: port1,
    });
    const service1 = await startServer({
      config: config1,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: true, runtimeHost: true, providerV3: true },
      nativeHostsOptions: {
        buildId: buildA,
        providerV3Options: { preferRuntimeHost: true, allowPhase0LocalFallback: false },
        runtimeHostOptions: { persistAcrossRestart: true, orphanGraceMs: 45_000 },
      },
      contextFactory: (cfg, opts) => {
        ctx1 = createContext(cfg, opts);
        return ctx1;
      },
    });
    let service1Stopped = false;
    cleanups.push(async () => {
      if (!service1Stopped) await service1.stop().catch(() => undefined);
    });

    const descPath = runtimeHostDescriptorPath(dataDir);
    expect(fs.existsSync(descPath)).toBe(true);
    const oldDesc = JSON.parse(fs.readFileSync(descPath, 'utf8')) as { hostPid: number; buildId?: string };
    expect(oldDesc.buildId).toBe(buildA);
    const oldHostId = await captureRequiredIdentity(oldDesc.hostPid);
    trackedProcesses.push({ identity: oldHostId, fixtureDir: root });

    const m1 = ctx1!.agents.managed!;
    const sess = m1.create({
      idempotencyKey: 'mh2-claude-sess',
      provider: 'claude',
      cwd: projectDir,
      title: 'MH2 Build Change',
      config: {
        model: 'claude-sonnet-4-5',
        policy: 'workspace',
        access: 'restricted',
        approvals: 'ask',
        trustRuntime: true,
      },
    });

    const sent = await m1.send(sess.id, {
      idempotencyKey: 'mh2-send-1',
      text: 'Print C1_CLAUDE_PRE_mh2 and edit sample.txt to add line 2: trial mh2',
    });
    const actionId = sent.id;

    // Wait until the stand-in Claude turn is running inside the runtime host and emits pre-approval text.
    await vi.waitFor(() => {
      const records = readTraceRecords(traceFile);
      expect(records.length).toBe(1);
      const liveSnap = m1.snapshot(sess.id);
      expect(liveSnap.requests.some((r) => r.state === 'pending')).toBe(true);
    }, { timeout: 25_000 });

    const preDetachTrace = readTraceRecords(traceFile);
    expect(preDetachTrace.length).toBe(1);
    const standinId = await captureRequiredIdentity(preDetachTrace[0]!.pid);
    trackedProcesses.push({ identity: standinId, fixtureDir: root });

    // Planned detach from Boot 1 (simulating an upgrade handoff onto a different buildId).
    await service1.restartDetach();
    service1Stopped = true;
    expect(await observeExactProcess(oldHostId)).toBe('alive');

    // Boot 2 with a DIFFERENT buildId -> must cleanly retire the old host and settle the hosted turn as interrupted/unknown with 0 resends.
    const port2 = await findFreePort();
    let ctx2: AppContext | undefined;
    const config2 = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      port: port2,
    });
    const service2 = await startServer({
      config: config2,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: true, runtimeHost: true, providerV3: true },
      nativeHostsOptions: {
        buildId: buildB,
        providerV3Options: { preferRuntimeHost: true, allowPhase0LocalFallback: false },
        runtimeHostOptions: { persistAcrossRestart: true, orphanGraceMs: 45_000 },
      },
      contextFactory: (cfg, opts) => {
        ctx2 = createContext(cfg, opts);
        return ctx2;
      },
    });
    cleanups.push(async () => { await service2.stop(); });

    // Old host PID+creationTime+executable MUST exit cleanly; new host has buildB and different PID.
    expect(await waitForVerifiedProcessGone(oldHostId, 10_000)).toEqual({ ok: true, state: 'gone' });
    expect(await waitForVerifiedProcessGone(standinId, 10_000)).toEqual({ ok: true, state: 'gone' });
    expect(ctx2!.nativeHosts!.supervisedRuntimeHost?.reattached).toBe(false);
    expect(ctx2!.nativeHosts!.supervisedRuntimeHost?.getRetiredIncompatibleHost()?.retired).toBe(true);

    const newDesc = JSON.parse(fs.readFileSync(descPath, 'utf8')) as { hostPid: number; buildId?: string };
    expect(newDesc.buildId).toBe(buildB);
    expect(newDesc.hostPid).not.toBe(oldDesc.hostPid);

    // Hosted turn settles cleanly in ManagedSessions and SendLedger as interrupted/unknown; ZERO resends!
    const m2 = ctx2!.agents.managed!;
    const afterSnap = m2.snapshot(sess.id);
    const settledAction = afterSnap.actions.find((a) => a.id === actionId);
    expect(settledAction).toBeTruthy();
    expect(['interrupted', 'unknown', 'failed']).toContain(settledAction!.terminalResult?.state ?? afterSnap.session.execution);
    expect(['unknown', 'interrupted', 'acknowledged']).toContain(settledAction!.delivery);
    expect(afterSnap.requests.filter((r) => r.state === 'pending').length).toBe(0);

    const ledger2 = new SendLedger({ dataDir });
    const ledgerEntry = ledger2.get(actionId);
    expect(ledgerEntry).toBeTruthy();
    expect(ledgerEntry!.status).toBe('unknown');
    expect(ledgerEntry!.autoResend).toBe(false);

    // Wait briefly to confirm nothing auto-resends on Boot 2.
    await new Promise((r) => setTimeout(r, 800));
    expect(readTraceRecords(traceFile).length).toBe(1);
  }, 60_000);

  it.skipIf(process.platform !== 'win32')('Must-Hold 3: abruptly terminating real startServer() child via verified single-handle Win32 TerminateProcess (no tree kill) causes runtime host and stand-in child to self-exit within bounded grace window and removes runtime-host.key', async () => {
    const root = mkTemp('lattice-s1-mh3-kill-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const binDir = path.join(root, 'bin');
    const traceFile = path.join(root, 'invocations.ndjson');
    const readyFile = path.join(root, 'service-ready.json');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'sample.txt'), 'line 1: initial\n', 'utf8');

    const standin = writeInstrumentedStandinClaude(binDir, traceFile);
    const providers = buildProviderConfig({ provider: 'claude', wiringOnly: false }) as Record<string, unknown>;
    providers.claudeBinary = standin.claudeCmd;
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ providers }, null, 2), 'utf8');

    const port = await findFreePort();
    const runnerScript = path.join(root, 'run-service.mjs');
    const startModuleUrl = pathToFileURL(path.join(REPO_ROOT, 'server', 'start.ts')).href;
    const configModuleUrl = pathToFileURL(path.join(REPO_ROOT, 'server', 'config.ts')).href;
    const appModuleUrl = pathToFileURL(path.join(REPO_ROOT, 'server', 'app.ts')).href;
    const tsxUrl = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

    fs.writeFileSync(
      runnerScript,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        `import { startServer } from ${JSON.stringify(startModuleUrl)};`,
        `import { loadConfig } from ${JSON.stringify(configModuleUrl)};`,
        `import { createContext } from ${JSON.stringify(appModuleUrl)};`,
        `const root = ${JSON.stringify(root)};`,
        `const dataDir = ${JSON.stringify(dataDir)};`,
        `const projectDir = ${JSON.stringify(projectDir)};`,
        `const readyFile = ${JSON.stringify(readyFile)};`,
        `const port = ${JSON.stringify(port)};`,
        'let capturedCtx;',
        'const config = loadConfig({ repoRoot: root, dataDir, vaultPath: path.join(root, "missing-vault"), roots: [root], port });',
        'const service = await startServer({',
        '  config,',
        '  seedReal: false,',
        '  discoverVault: false,',
        '  nativeHostFlags: { processHost: true, runtimeHost: true, providerV3: true },',
        '  nativeHostsOptions: {',
        '    providerV3Options: { preferRuntimeHost: true, allowPhase0LocalFallback: false },',
        '    runtimeHostOptions: { persistAcrossRestart: true, orphanGraceMs: 1500 },',
        '  },',
        '  contextFactory: (cfg, opts) => { capturedCtx = createContext(cfg, opts); return capturedCtx; },',
        '});',
        'const m = capturedCtx.agents.managed;',
        'const sess = m.create({',
        '  idempotencyKey: "mh3-sess",',
        '  provider: "claude",',
        '  cwd: projectDir,',
        '  title: "MH3 Kill Test",',
        '  config: { model: "claude-sonnet-4-5", policy: "workspace", access: "restricted", approvals: "ask", trustRuntime: true },',
        '});',
        'await m.send(sess.id, { idempotencyKey: "mh3-send-1", text: "Print C1_CLAUDE_PRE_mh3 and edit sample.txt to add line 2: trial mh3" });',
        'fs.writeFileSync(readyFile, JSON.stringify({ servicePid: process.pid, sessionId: sess.id, url: service.url }), "utf8");',
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
      'utf8',
    );

    const child = spawn(process.execPath, ['--import', tsxUrl, runnerScript], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        LATTICE_RUNTIME_HOST_ORPHAN_GRACE_MS: '1500',
        LATTICE_RUNTIME_HOST_PARENT_POLL_MS: '100',
      },
    });
    let stderrTail = '';
    child.stderr?.on('data', (chunk) => { stderrTail = (stderrTail + String(chunk)).slice(-2000); });
    const servicePid = child.pid!;
    const serviceId = await captureRequiredIdentity(servicePid);
    trackedProcesses.push({ identity: serviceId, fixtureDir: root });

    // Wait until the real service is up, runtime-host.key exists, and stand-in Claude is running inside the host.
    await vi.waitFor(() => {
      if (child.exitCode !== null) {
        throw new Error(`Service child exited early (${child.exitCode}): ${stderrTail}`);
      }
      expect(fs.existsSync(readyFile)).toBe(true);
      expect(fs.existsSync(runtimeHostDescriptorPath(dataDir))).toBe(true);
      expect(readTraceRecords(traceFile).length).toBeGreaterThanOrEqual(1);
    }, { timeout: 30_000 });

    const descPath = runtimeHostDescriptorPath(dataDir);
    const hostDesc = JSON.parse(fs.readFileSync(descPath, 'utf8')) as { hostPid: number };
    const hostId = await captureRequiredIdentity(hostDesc.hostPid);
    trackedProcesses.push({ identity: hostId, fixtureDir: root });

    const standinPid = readTraceRecords(traceFile)[0]!.pid;
    const standinId = await captureRequiredIdentity(standinPid);
    trackedProcesses.push({ identity: standinId, fixtureDir: root });

    // Abruptly terminate ONLY the verified service process via single-handle Win32 TerminateProcess (NO /T tree kill, NO clean restartDetach).
    const killRes = await killVerifiedProcessOnly(serviceId);
    expect(killRes).toEqual({ ok: true, state: 'gone' });
    expect(await waitForVerifiedProcessGone(serviceId, 5_000)).toEqual({ ok: true, state: 'gone' });

    // Within bounded grace window, runtime host AND stand-in child MUST exit (via Win32 job custody or orphan grace).
    expect(await waitForVerifiedProcessGone(hostId, 12_000)).toEqual({ ok: true, state: 'gone' });
    expect(await waitForVerifiedProcessGone(standinId, 12_000)).toEqual({ ok: true, state: 'gone' });
    // Any descriptor left by an OS hard-kill is rejected as stale (never adopted) and cleaned up by a subsequent start.
    if (fs.existsSync(descPath)) {
      const check = await readAndVerifyHostDescriptor(descPath, { kind: 'runtime-host', dataDir });
      expect(check.ok).toBe(false);
      expect(check.stale).toBe(true);
    }

    // Part B: Detached host whose service never returns (un-reattached orphan grace expiry) self-exits and removes runtime-host.key itself!
    const root2 = mkTemp('lattice-s1-mh3-grace-');
    const dataDir2 = path.join(root2, 'data');
    const projectDir2 = path.join(root2, 'project');
    const binDir2 = path.join(root2, 'bin');
    const traceFile2 = path.join(root2, 'invocations.ndjson');
    fs.mkdirSync(dataDir2, { recursive: true });
    fs.mkdirSync(projectDir2, { recursive: true });
    fs.mkdirSync(binDir2, { recursive: true });
    fs.writeFileSync(path.join(projectDir2, 'sample.txt'), 'line 1: initial\n', 'utf8');
    const standin2 = writeInstrumentedStandinClaude(binDir2, traceFile2);
    const providers2 = buildProviderConfig({ provider: 'claude', wiringOnly: false }) as Record<string, unknown>;
    providers2.claudeBinary = standin2.claudeCmd;
    fs.writeFileSync(path.join(dataDir2, 'config.json'), JSON.stringify({ providers: providers2 }, null, 2), 'utf8');

    const port2 = await findFreePort();
    let ctxG: AppContext | undefined;
    const svcG = await startServer({
      config: loadConfig({ repoRoot: root2, dataDir: dataDir2, vaultPath: path.join(root2, 'missing-vault'), roots: [root2], port: port2 }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: true, runtimeHost: true, providerV3: true },
      nativeHostsOptions: {
        providerV3Options: { preferRuntimeHost: true, allowPhase0LocalFallback: false },
        runtimeHostOptions: { persistAcrossRestart: true, orphanGraceMs: 1_500 },
      },
      contextFactory: (cfg, opts) => { ctxG = createContext(cfg, opts); return ctxG; },
    });
    let svcGStopped = false;
    cleanups.push(async () => { if (!svcGStopped) await svcG.stop().catch(() => undefined); });

    const descPath2 = runtimeHostDescriptorPath(dataDir2);
    const hostDesc2 = JSON.parse(fs.readFileSync(descPath2, 'utf8')) as { hostPid: number };
    const hostId2 = await captureRequiredIdentity(hostDesc2.hostPid);
    trackedProcesses.push({ identity: hostId2, fixtureDir: root2 });

    const mg = ctxG!.agents.managed!;
    const sessG = mg.create({
      idempotencyKey: 'mh3-grace-sess',
      provider: 'claude',
      cwd: projectDir2,
      title: 'MH3 Grace Test',
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'restricted', approvals: 'ask', trustRuntime: true },
    });
    await mg.send(sessG.id, { idempotencyKey: 'mh3-grace-send', text: 'Print C1_CLAUDE_PRE_mh3g and edit sample.txt to add line 2: trial mh3g' });
    await vi.waitFor(() => { expect(readTraceRecords(traceFile2).length).toBeGreaterThanOrEqual(1); }, { timeout: 25_000 });
    const standinPid2 = readTraceRecords(traceFile2)[0]!.pid;
    const standinId2 = await captureRequiredIdentity(standinPid2);
    trackedProcesses.push({ identity: standinId2, fixtureDir: root2 });

    await svcG.restartDetach();
    svcGStopped = true;
    // Orphan grace expires (clamped minimum 5s or configured grace) -> host & stand-in self-exit and remove runtime-host.key.
    expect(await waitForVerifiedProcessGone(hostId2, 15_000)).toEqual({ ok: true, state: 'gone' });
    expect(await waitForVerifiedProcessGone(standinId2, 15_000)).toEqual({ ok: true, state: 'gone' });
    await vi.waitFor(() => {
      expect(fs.existsSync(descPath2)).toBe(false);
    }, { timeout: 5_000 });
  }, 90_000);

  it('Item 3 stand-in proof contract: rejects missing createdAt/executable before tracking or killing, never counts inaccessible or thrown errors as gone, preserves distinct reused without killing, and returns ok on gone', async () => {
    const validId: OwnedProcessIdentity = {
      pid: 42424,
      createdAt: '133700000000000000',
      executable: 'C:\\Program Files\\nodejs\\node.exe',
    };

    // (a) Missing createdAt or executable rejected BEFORE tracking or killing (end is NEVER called).
    await expect(
      captureRequiredIdentity(validId.pid, async () => ({
        state: 'same',
        identity: { pid: validId.pid, createdAt: '', executable: validId.executable },
      })),
    ).rejects.toThrow(/required verified process identity/i);
    await expect(
      captureRequiredIdentity(validId.pid, async () => ({
        state: 'same',
        identity: { pid: validId.pid, createdAt: validId.createdAt, executable: '' },
      })),
    ).rejects.toThrow(/required verified process identity/i);
    await expect(
      captureRequiredIdentity(validId.pid, async () => ({ state: 'inaccessible', detail: 'access denied' })),
    ).rejects.toThrow(/required verified process identity/i);

    const endSpy = vi.fn<ProcessInspector>(async () => ({ state: 'same', identity: validId }));
    expect(await killVerifiedProcessOnly({ pid: validId.pid, createdAt: '', executable: validId.executable }, endSpy)).toEqual({
      ok: false,
      state: 'inaccessible',
    });
    expect(await killVerifiedProcessOnly({ pid: validId.pid, createdAt: validId.createdAt, executable: 'relative.exe' }, endSpy)).toEqual({
      ok: false,
      state: 'inaccessible',
    });
    expect(endSpy).not.toHaveBeenCalled();

    // (b) 'inaccessible' observation and thrown inspector error return { ok: false, state: 'inaccessible' } (NEVER counted as 'gone').
    expect(
      await waitForVerifiedProcessGone(validId, 30, async () => ({ state: 'inaccessible', detail: 'denied' }), 5),
    ).toEqual({ ok: false, state: 'inaccessible' });
    expect(
      await waitForVerifiedProcessGone(validId, 30, async () => { throw new Error('inspector failed'); }, 5),
    ).toEqual({ ok: false, state: 'inaccessible' });
    const inaccKillSpy = vi.fn<ProcessInspector>(async () => ({ state: 'inaccessible' }));
    expect(await killVerifiedProcessOnly(validId, inaccKillSpy)).toEqual({ ok: false, state: 'inaccessible' });
    expect(inaccKillSpy).toHaveBeenCalledWith(validId.pid, validId, false);
    expect(inaccKillSpy).not.toHaveBeenCalledWith(validId.pid, validId, true);

    // (c) 'reused' returns distinct 'reused' without killing the unrelated process.
    const reusedSpy = vi.fn<ProcessInspector>(async (_pid, _expected, end) => {
      if (end) throw new Error('must never attempt to kill a reused PID');
      return {
        state: 'reused',
        identity: { pid: validId.pid, createdAt: '133999999999999999', executable: 'C:\\Windows\\System32\\notepad.exe' },
      };
    });
    expect(await observeExactProcess(validId, reusedSpy)).toBe('reused');
    expect(await waitForVerifiedProcessGone(validId, 30, reusedSpy, 5)).toEqual({ ok: true, state: 'reused' });
    expect(await killVerifiedProcessOnly(validId, reusedSpy)).toEqual({ ok: true, state: 'reused' });
    expect(reusedSpy).not.toHaveBeenCalledWith(validId.pid, validId, true);

    // (d) 'gone' returns { ok: true, state: 'gone' }.
    let polls = 0;
    const goneSpy = vi.fn<ProcessInspector>(async () => {
      polls += 1;
      return polls < 2 ? { state: 'same', identity: validId } : { state: 'gone' };
    });
    expect(await waitForVerifiedProcessGone(validId, 200, goneSpy, 5)).toEqual({ ok: true, state: 'gone' });

    // Static guard: no bare-PID taskkill invocation remains in this test file.
    const src = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
    expect(src).not.toMatch(/taskkill\.exe/i);
    expect(src).not.toMatch(/spawnSync\s*\(/);
  });

  it('Section 3 verified fixture teardown: never short-circuits on failed/throwing kills, preserves unresolved fixture dirs (and all dirs when fixtureDir is omitted), rejects with diagnostic error, and cleans up on happy path', async () => {
    const syntheticDirs: string[] = [];
    const mkSynthetic = (prefix: string): string => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      syntheticDirs.push(dir);
      return dir;
    };

    try {
      // (a) Negative stand-in case: mixed clean, inaccessible, alive, and throwing kills.
      const cleanDir = mkSynthetic('lattice-s1-s3-clean-');
      const inaccDir = mkSynthetic('lattice-s1-s3-inacc-');
      const aliveDir = mkSynthetic('lattice-s1-s3-alive-');
      const thrownDir = mkSynthetic('lattice-s1-s3-thrown-');
      fs.writeFileSync(path.join(inaccDir, 'evidence.txt'), 'inaccessible evidence', 'utf8');
      fs.writeFileSync(path.join(aliveDir, 'evidence.txt'), 'alive evidence', 'utf8');
      fs.writeFileSync(path.join(thrownDir, 'evidence.txt'), 'thrown evidence', 'utf8');

      const idClean: OwnedProcessIdentity = { pid: 50001, createdAt: '133700000000000001', executable: 'C:\\Program Files\\nodejs\\node.exe' };
      const idInacc: OwnedProcessIdentity = { pid: 50002, createdAt: '133700000000000002', executable: 'C:\\Program Files\\nodejs\\node.exe' };
      const idAlive: OwnedProcessIdentity = { pid: 50003, createdAt: '133700000000000003', executable: 'C:\\Program Files\\nodejs\\node.exe' };
      const idThrown: OwnedProcessIdentity = { pid: 50004, createdAt: '133700000000000004', executable: 'C:\\Program Files\\nodejs\\node.exe' };

      const cleanupOrder: string[] = [];
      const localCleanups: Array<() => Promise<void> | void> = [
        () => { cleanupOrder.push('first'); },
        () => { cleanupOrder.push('second-throws'); throw new Error('cleanup boom'); },
      ];
      const localTracked: TrackedProcessEntry[] = [
        { identity: idClean, fixtureDir: cleanDir },
        { identity: idInacc, fixtureDir: process.platform === 'win32' ? `${inaccDir.toUpperCase()}\\` : `${inaccDir}/` },
        { identity: idAlive, fixtureDir: aliveDir },
        { identity: idThrown, fixtureDir: thrownDir },
      ];
      const localTempDirs: string[] = [cleanDir, inaccDir, aliveDir, thrownDir];

      const killOrder: number[] = [];
      const killFn: VerifiedProcessKiller = async (identity) => {
        killOrder.push(identity.pid!);
        if (identity.pid === idThrown.pid) throw new Error('kill boom');
        if (identity.pid === idAlive.pid) return { ok: false, state: 'alive' };
        if (identity.pid === idInacc.pid) return { ok: false, state: 'inaccessible' };
        return { ok: true, state: 'gone' };
      };

      let teardownErr: unknown;
      try {
        await runVerifiedFixtureTeardown({
          cleanups: localCleanups,
          trackedProcesses: localTracked,
          tempDirs: localTempDirs,
          killFn,
        });
      } catch (err) {
        teardownErr = err;
      }

      // All cleanups and all tracked processes must have been attempted in reverse order (never short-circuited).
      expect(cleanupOrder).toEqual(['second-throws', 'first']);
      expect(killOrder).toEqual([idThrown.pid, idAlive.pid, idInacc.pid, idClean.pid]);
      expect(localCleanups).toEqual([]);
      expect(localTracked).toEqual([]);
      expect(localTempDirs).toEqual([]);

      // Unrelated clean fixture dir removed; unresolved dirs preserved on disk; error rejected.
      expect(fs.existsSync(cleanDir)).toBe(false);
      expect({
        rejected: teardownErr instanceof Error,
        preservedInacc: fs.existsSync(inaccDir),
        preservedAlive: fs.existsSync(aliveDir),
        preservedThrown: fs.existsSync(thrownDir),
      }).toEqual({
        rejected: true,
        preservedInacc: true,
        preservedAlive: true,
        preservedThrown: true,
      });

      const msg = (teardownErr as Error).message;
      expect(msg).toContain(String(idInacc.pid));
      expect(msg).toContain(idInacc.createdAt);
      expect(msg).toContain('inaccessible');
      expect(msg).toContain(String(idAlive.pid));
      expect(msg).toContain(idAlive.createdAt);
      expect(msg).toContain('alive');
      expect(msg).toContain(String(idThrown.pid));
      expect(msg).toContain(idThrown.createdAt);
      expect(msg).toContain('kill boom');
      expect(msg).toContain(inaccDir);
      expect(msg).toContain(aliveDir);
      expect(msg).toContain(thrownDir);
      expect(msg).not.toContain(cleanDir);

      // (b) Fail-closed case: unresolved entry omits fixtureDir -> preserves ALL remaining tempDirs on disk.
      const fcDir1 = mkSynthetic('lattice-s1-s3-fc1-');
      const fcDir2 = mkSynthetic('lattice-s1-s3-fc2-');
      const idUnscoped: OwnedProcessIdentity = { pid: 50005, createdAt: '133700000000000005', executable: 'C:\\Program Files\\nodejs\\node.exe' };
      const idScopedOk: OwnedProcessIdentity = { pid: 50006, createdAt: '133700000000000006', executable: 'C:\\Program Files\\nodejs\\node.exe' };

      let fcErr: unknown;
      try {
        await runVerifiedFixtureTeardown({
          cleanups: [],
          trackedProcesses: [
            { identity: idScopedOk, fixtureDir: fcDir1 },
            { identity: idUnscoped },
          ],
          tempDirs: [fcDir1, fcDir2],
          killFn: async (id) => (id.pid === idScopedOk.pid ? { ok: true, state: 'gone' } : { ok: false, state: 'inaccessible' }),
        });
      } catch (err) {
        fcErr = err;
      }
      expect(fcErr).toBeInstanceOf(Error);
      expect(fs.existsSync(fcDir1)).toBe(true);
      expect(fs.existsSync(fcDir2)).toBe(true);
      expect((fcErr as Error).message).toContain(String(idUnscoped.pid));
      expect((fcErr as Error).message).toContain(fcDir1);
      expect((fcErr as Error).message).toContain(fcDir2);

      // (c) Happy path: 'gone' + 'reused' removes all tempDirs and resolves with unresolved: [].
      const happyDir1 = mkSynthetic('lattice-s1-s3-happy1-');
      const happyDir2 = mkSynthetic('lattice-s1-s3-happy2-');
      const idGone: OwnedProcessIdentity = { pid: 50007, createdAt: '133700000000000007', executable: 'C:\\Program Files\\nodejs\\node.exe' };
      const idReused: OwnedProcessIdentity = { pid: 50008, createdAt: '133700000000000008', executable: 'C:\\Program Files\\nodejs\\node.exe' };

      const happyRes = await runVerifiedFixtureTeardown({
        cleanups: [],
        trackedProcesses: [
          { identity: idGone, fixtureDir: happyDir1 },
          { identity: idReused, fixtureDir: happyDir2 },
        ],
        tempDirs: [happyDir1, happyDir2],
        killFn: async (id) => (id.pid === idGone.pid ? { ok: true, state: 'gone' } : { ok: true, state: 'reused' }),
      });
      expect(happyRes.unresolved).toEqual([]);
      expect(happyRes.preservedDirs).toEqual([]);
      expect(happyRes.removedDirs).toEqual([happyDir2, happyDir1]);
      expect(happyRes.cleanupErrors).toEqual([]);
      expect(fs.existsSync(happyDir1)).toBe(false);
      expect(fs.existsSync(happyDir2)).toBe(false);

      // (d) Removal error on one clean dir does not skip removing remaining dirs and is captured in cleanupErrors.
      const rmFailDir = mkSynthetic('lattice-s1-s3-rmfail-');
      const rmOkDir = mkSynthetic('lattice-s1-s3-rmok-');
      const rmRes = await runVerifiedFixtureTeardown({
        cleanups: [],
        trackedProcesses: [],
        tempDirs: [rmOkDir, rmFailDir],
        removeDirFn: (dir) => {
          if (dir === rmFailDir) throw new Error('ebusy simulated');
          fs.rmSync(dir, { recursive: true, force: true });
        },
      });
      expect(rmRes.unresolved).toEqual([]);
      expect(rmRes.removedDirs).toEqual([rmOkDir]);
      expect(rmRes.cleanupErrors).toEqual([expect.stringContaining('ebusy simulated')]);
      expect(fs.existsSync(rmOkDir)).toBe(false);
      expect(fs.existsSync(rmFailDir)).toBe(true);
    } finally {
      for (const dir of syntheticDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  });
});
