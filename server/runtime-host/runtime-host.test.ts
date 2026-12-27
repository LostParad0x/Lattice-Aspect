import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LatticeDbClient } from '../db/lattice-client.js';
import { RuntimeEventJournal } from './journal.js';
import { hostRuntimeOverrides } from './binary-env.js';
import { RuntimeHostClient } from './client.js';
import { isRuntimeHostMain, RuntimeHostServer, spawnRuntimeHostProcess, type SpawnedRuntimeHostHandle } from './host-process.js';
import { sanitizeRuntimeHostReason, supervisedRequestTimeouts, SupervisedRuntimeHostClient } from './supervised-client.js';
import type { RuntimeJournalEvent } from './protocol.js';
import type { ProcessHost } from '../process/host.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

it('keeps the selected Codex home across the host cwd change without forwarding credentials or hooks', () => {
  expect(hostRuntimeOverrides({ CODEX_HOME: ' my profile/.codex ', OPENAI_API_KEY: 'fixture',
    OPENAI_BASE_URL: 'fixture', CODEX_AUTH_TOKEN: 'fixture', NODE_OPTIONS: 'fixture' }))
    .toEqual({ CODEX_HOME: path.resolve('my profile/.codex') });
  expect(hostRuntimeOverrides({ CODEX_HOME: '  ' })).toEqual({});
});

it('preserves Claude subscription profile and binary selection without forwarding credentials or startup hooks', () => {
  const env = hostRuntimeOverrides({ AGENTIC_OS_CLAUDE_BIN: ' chosen.exe ', CLAUDE_CONFIG_DIR: ' custom-profile ',
    ANTHROPIC_API_KEY: 'fixture', CLAUDE_CODE_OAUTH_TOKEN: 'fixture', NODE_OPTIONS: 'fixture', ANTHROPIC_BASE_URL: 'fixture' });
  expect(env).toEqual({ AGENTIC_OS_CLAUDE_BIN: 'chosen.exe', CLAUDE_CONFIG_DIR: path.resolve('custom-profile') });
  expect(hostRuntimeOverrides({ CLAUDE_CONFIG_DIR: '  ' })).toEqual({});
  expect(hostRuntimeOverrides({ GROK_HOME: 'other-profile', GROK_API_KEY: 'fixture', GROK_OIDC_ISSUER: 'blocked' })).toEqual({ GROK_HOME: path.resolve('other-profile') });
});

it('preserves only the configured Hermes profile directory on the way to the host', () => {
  expect(hostRuntimeOverrides({ HERMES_HOME: ' relative/profile ', HERMES_API_KEY: 'fixture', HERMES_GATEWAY: 'fixture' }))
    .toEqual({ HERMES_HOME: path.resolve('relative/profile') });
  expect(hostRuntimeOverrides({ HERMES_HOME: ' ' })).toEqual({});
});

describe('ACP startup and runtime-host deadlines', () => {
  afterEach(() => { vi.useRealTimers(); });

  function connected() {
    vi.useFakeTimers();
    const client = new RuntimeHostClient({ endpoint: 'test', authToken: 'test', ...supervisedRequestTimeouts() });
    const frames: { id: number; op: string }[] = [];
    Object.assign(client, { writer: { destroyed: false, writeFrame: (frame: typeof frames[number]) => { frames.push(frame); return true; } } });
    return { client, frames };
  }

  const spec = { sessionId: 's', cwd: process.cwd(), visibility: 'durable', confinement: 'standard-local' } as const;

  it('keeps a cold Hermes, Grok or OpenCode handshake while pings and Strata keep the ordinary bound', async () => {
    const { client, frames } = connected();
    const waiting = [
      client.openSession({ ...spec, provider: 'local', localBackend: 'hermes' }),
      client.openSession({ ...spec, provider: 'grok' }),
      client.openSession({ ...spec, provider: 'antigravity' }),
      client.openSession({ ...spec, provider: 'opencode' }),
    ].map(p => p.catch((e: Error) => e.message));
    const ordinary = [client.ping(), client.openSession({ ...spec, provider: 'local', localBackend: 'strata' })]
      .map(p => p.catch((e: Error) => e.message));
    await vi.advanceTimersByTimeAsync(56_300);
    expect(await Promise.all(ordinary)).toEqual([expect.stringMatching(/ping.*15000ms/), expect.stringMatching(/openSession.*15000ms/)]);
    for (const f of frames.slice(0, 4)) client['handleIncomingFrame']({ id: f.id, ok: true, value: { sessionId: 's' } });
    expect(await Promise.all(waiting)).toEqual(Array(4).fill({ sessionId: 's' }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honours a caller-supplied limit on setup too', () => {
    expect(supervisedRequestTimeouts(710)).toEqual({ requestTimeoutMs: 710, acpSetupTimeoutMs: 710 });
  });

  it('bounds a silent ACP handshake and never treats silence as a successful open', async () => {
    const { client } = connected();
    const result = client.openSession({ ...spec, provider: 'local', localBackend: 'hermes' }).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(135_000);
    expect(await result).toMatch(/openSession.*135000ms/);
    expect(vi.getTimerCount()).toBe(0);
  });
});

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

describe('lattice-runtime-host (WP-2 out-of-process relay, replay, fencing & SQLite reconciliation)', () => {
  const tempDirs: string[] = [];
  const servers: RuntimeHostServer[] = [];
  const spawnedHosts: SpawnedRuntimeHostHandle[] = [];
  const supervisedClients: SupervisedRuntimeHostClient[] = [];
  const clients: RuntimeHostClient[] = [];
  const dbs: LatticeDbClient[] = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (supervisedClients.length > 0) {
      await supervisedClients.pop()?.shutdown().catch(() => undefined);
    }
    while (clients.length > 0) {
      clients.pop()?.disconnect();
    }
    while (servers.length > 0) {
      await servers.pop()?.close().catch(() => undefined);
    }
    while (spawnedHosts.length > 0) {
      spawnedHosts.pop()?.kill();
    }
    while (dbs.length > 0) {
      await dbs.pop()?.close().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('contains zero electron imports anywhere in server/runtime-host/', () => {
    const files = fs.readdirSync(THIS_DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const file of files) {
      const src = fs.readFileSync(path.join(THIS_DIR, file), 'utf8');
      expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
      expect(src).not.toMatch(/\brequire\(\s*['"]electron['"]\s*\)/);
      expect(src).not.toMatch(/\bimport\(\s*['"]electron['"]\s*\)/);
    }
  });

  it('rejects bad auth tokens and permanently rejects backend="cursor"', async () => {
    const journalDir = mkTemp('lattice-rh-auth-');
    const server = new RuntimeHostServer({
      journalDir,
      processHostOptions: { backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid' },
    });
    servers.push(server);
    await server.start();

    const badClient = new RuntimeHostClient({ endpoint: server.endpoint, authToken: '0'.repeat(64) });
    clients.push(badClient);
    await expect(badClient.connect()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    const goodClient = new RuntimeHostClient({ endpoint: server.endpoint, authToken: server.authToken });
    clients.push(goodClient);
    await goodClient.connect();
    const pong = await goodClient.ping();
    expect(pong.pong).toBe(true);

    await expect(goodClient.submitTurn({
      operationId: 'op-cursor-bad',
      orderingScope: 'scope-cursor',
      sessionId: 'sess-cursor',
      backend: 'cursor' as unknown as 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', 'console.log("no")'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }, 20_000);

  it('survives client disconnect in a real out-of-process host, replays journal on reconnect, and commits results + events into SQLite', async () => {
    const root = mkTemp('lattice-rh-e2e-');
    const journalDir = path.join(root, 'journal');
    const dbPath = path.join(root, 'lattice.db');

    const hostProc = await spawnRuntimeHostProcess({
      journalDir,
      backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid',
    });
    spawnedHosts.push(hostProc);
    expect(hostProc.pid).toBeGreaterThan(0);
    expect(hostProc.pid).not.toBe(process.pid);

    const db = await LatticeDbClient.open(dbPath);
    dbs.push(db);

    const opId = 'op-survive-disconnect-1';
    const scope = 'agent-alpha:sess-1';
    await db.enqueueOutbox({
      operationId: opId,
      orderingScope: scope,
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: JSON.stringify({ prompt: 'hello' }),
    });
    const claimed = await db.claimNextOutbox({ leaseOwner: 'host-test', leaseMs: 30_000, orderingScope: scope });
    expect(claimed?.operationId).toBe(opId);
    await db.markOutboxAcknowledged(opId, { expectedFencingEpoch: 1, leaseOwner: 'host-test' });

    const client = new RuntimeHostClient({ endpoint: hostProc.endpoint, authToken: hostProc.authToken });
    clients.push(client);
    await client.connect();

    const submitted = await client.submitTurn({
      operationId: opId,
      orderingScope: scope,
      sessionId: 'sess-1',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: [
        '-e',
        'setTimeout(() => { console.log("TURN_OUTPUT_OK token=sk-ant-api03-1234567890abcdefghijklmnop"); process.exit(0); }, 400);',
      ],
      cwd: os.tmpdir(),
      timeoutMs: 10_000,
    });
    expect(submitted.status).toBe('running');

    // Disconnect client immediately while out-of-process host runs the turn!
    client.disconnect();
    expect(client.connected).toBe(false);

    // Wait for turn to finish while client is disconnected, then reconnect and replay.
    await sleep(750);
    await client.reconnect();

    const replayed: RuntimeJournalEvent[] = [];
    const sub = await client.subscribe(opId, (evt) => replayed.push(evt), 0);
    await sleep(100);
    sub.unsubscribe();

    expect(replayed.map((e) => e.type)).toEqual(['accepted', 'started', 'stdout', 'completed']);
    const stdoutEvt = replayed.find((e) => e.type === 'stdout');
    const stdoutText = JSON.stringify(stdoutEvt?.payload ?? '');
    expect(stdoutText).toContain('TURN_OUTPUT_OK');
    expect(stdoutText).not.toContain('sk-ant-api03-1234567890abcdefghijklmnop');

    // Bridge host journal replay into real SQLite outbox_results + execution_events via Aura's WP-2 requirement
    // (simulating startup reconciliation once the disconnected client's 30s lease has expired).
    const report = await client.reconcileOutboxWithDb(db, { nowMs: Date.now() + 60_000 });
    expect(report.adoptedCompleted).toBe(1);

    const item = await db.getOutboxOperation(opId);
    expect(item?.state).toBe('completed');

    const committedResult = await db.getOutboxResult(opId);
    expect(committedResult).toBeDefined();
    expect(committedResult!.operationId).toBe(opId);
    expect(committedResult!.resultJson).toContain('TURN_OUTPUT_OK');

    const persistedEvents = await db.listExecutionEvents(opId);
    expect(persistedEvents.length).toBe(4);
    expect(persistedEvents.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(persistedEvents.some((e) => e.payloadJson.includes('sk-ant-api03-1234567890abcdefghijklmnop'))).toBe(false);

    await client.shutdownHost();
  }, 30_000);

  it('enforces fencingEpoch monotonicity, idempotent retry, and forced stopTurn with 0 orphans', async () => {
    const journalDir = mkTemp('lattice-rh-fence-');
    const server = new RuntimeHostServer({
      journalDir,
      processHostOptions: { backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid' },
    });
    servers.push(server);
    await server.start();

    const client = new RuntimeHostClient({ endpoint: server.endpoint, authToken: server.authToken });
    clients.push(client);
    await client.connect();

    // Advance epoch to 2 on scope-fence.
    const first = await client.submitTurn({
      operationId: 'op-fence-2',
      orderingScope: 'scope-fence',
      sessionId: 'sess-fence',
      backend: 'codex',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      cwd: os.tmpdir(),
      timeoutMs: 20_000,
    });
    expect(first.pid).toBeGreaterThan(0);

    // Idempotent duplicate submit returns the existing meta without spawning another process.
    const dup = await client.submitTurn({
      operationId: 'op-fence-2',
      orderingScope: 'scope-fence',
      sessionId: 'sess-fence',
      backend: 'codex',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      cwd: os.tmpdir(),
      timeoutMs: 20_000,
    });
    expect(dup.pid).toBe(first.pid);

    // Stale epoch 1 is rejected with STALE_FENCING_EPOCH.
    await expect(client.submitTurn({
      operationId: 'op-fence-stale-1',
      orderingScope: 'scope-fence',
      sessionId: 'sess-fence',
      backend: 'codex',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', 'console.log("stale")'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'STALE_FENCING_EPOCH' });

    // Forced stopTurn kills the running tree cleanly with 0 orphans.
    const stopped = await client.stopTurn('op-fence-2', 'user_stop');
    expect(stopped.stopped).toBe(true);

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && first.pid && isPidAlive(first.pid)) {
      await sleep(50);
    }
    expect(isPidAlive(first.pid!)).toBe(false);

    await sleep(100);
    const queried = await client.queryOperation('op-fence-2');
    expect(queried.status).toBe('stopped');
  }, 25_000);

  it('closes A2.1-A2.6 and O4: operation conflict, failed spawn, stopTurn during pending start, epoch bump stops old gen, corrupt meta conservative unknown, no fake completed for failed/stopped, and truncated journal line repair', async () => {
    const root = mkTemp('lattice-rh-a2o4-');
    const journalDir = path.join(root, 'journal');
    const dbPath = path.join(root, 'lattice.db');

    // O4: truncated trailing journal line must be repaired before next append so next event is never swallowed.
    const journal = new RuntimeEventJournal(journalDir);
    const e1 = journal.appendEvent('op-o4', 'accepted', { step: 1 });
    expect(e1.seq).toBe(1);
    const eventFile = fs.readdirSync(journalDir).find((f) => f.includes('op-o4') && f.endsWith('.events.ndjson'))!;
    fs.appendFileSync(path.join(journalDir, eventFile), '{"operationId":"op-o4","seq":2,"trun');
    const e2 = journal.appendEvent('op-o4', 'completed', { step: 2 });
    expect(e2.seq).toBe(2);
    const replayedO4 = journal.replayFrom('op-o4', 0);
    expect(replayedO4.map((e) => ({ seq: e.seq, type: e.type }))).toEqual([
      { seq: 1, type: 'accepted' },
      { seq: 2, type: 'completed' },
    ]);

    // A2.2 & A2.3: use a controllable stub ProcessHost with explicit deferred barriers for deterministic pending-start stopTurn and failed spawn.
    let spawnGateEnteredResolve!: () => void;
    const spawnGateEntered = new Promise<void>((r) => { spawnGateEnteredResolve = r; });
    let spawnGateRelease!: () => void;
    const spawnGate = new Promise<void>((r) => { spawnGateRelease = r; });
    let terminatedPending = false;
    let failNextSpawn = false;
    const stubHost: ProcessHost = {
      async spawn(req) {
        if (failNextSpawn) {
          failNextSpawn = false;
          throw new Error('simulated spawn failure');
        }
        if (req.key.includes('op-pending-stop')) {
          spawnGateEnteredResolve();
          await spawnGate;
        }
        let resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }) => void;
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }>((r) => {
          resolveExit = r;
        });
        return {
          key: req.key,
          policy: { kind: 'turn_managed', onBrokerExit: 'survive_and_reclaim', onServiceExit: 'terminate_tree', cooperativeGraceMs: 1000, holdChildrenAfterNormalExit: true, maxOutputBytes: 1024, allowBreakaway: true, brokerReplaceable: true },
          identity: Promise.resolve({ pid: 4242, createdAtNs: '1000', executablePath: process.execPath }),
          exited,
          writeStdin() { /* noop */ },
          endStdin() { /* noop */ },
          async terminateTree() {
            terminatedPending = true;
            resolveExit({ code: 1, signal: null, timedOut: false, stdout: '', stderr: '' });
            return { result: 'ended', remaining: 0 };
          },
          async release() { return 'released'; },
        };
      },
      async inspect() { return { state: 'gone' }; },
      async terminate() { return { state: 'gone' }; },
      async terminateTree() { return { result: 'ended', remaining: 0 }; },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members() { return { attached: false, members: [] }; },
      async release() { return 'released'; },
      health() { return { backend: 'posix-pgid', ready: true }; },
      async shutdown() { /* noop */ },
    };

    const server = new RuntimeHostServer({ journalDir, processHost: stubHost });
    servers.push(server);
    await server.start();

    const client = new RuntimeHostClient({ endpoint: server.endpoint, authToken: server.authToken });
    clients.push(client);
    await client.connect();

    // A2.2: failed spawn writes 'failed' (never leaves permanent 'running').
    failNextSpawn = true;
    await expect(client.submitTurn({
      operationId: 'op-fail-spawn',
      orderingScope: 'scope-a2',
      sessionId: 'sess-a2',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
    })).rejects.toThrow('simulated spawn failure');
    const failQuery = await client.queryOperation('op-fail-spawn');
    expect(failQuery.status).toBe('failed');

    // A2.1: duplicate operationId with different intent rejects with OPERATION_CONFLICT.
    await expect(client.submitTurn({
      operationId: 'op-fail-spawn',
      orderingScope: 'scope-a2',
      sessionId: 'sess-DIFFERENT',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '2'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });

    // A2.3: stopTurn during pending spawn cancels cleanly and terminates child immediately (deterministic barriers, zero sleep).
    let stopRecordedResolve!: () => void;
    const stopRecorded = new Promise<void>((r) => { stopRecordedResolve = r; });
    const serverInternals = server as unknown as {
      handleStopTurn: (operationId: string, reason?: string) => Promise<unknown>;
    };
    const origHandleStopTurn = serverInternals.handleStopTurn.bind(server);
    serverInternals.handleStopTurn = (operationId: string, reason?: string) => {
      const p = origHandleStopTurn(operationId, reason);
      if (operationId === 'op-pending-stop') {
        // handleStopTurn sets pending.cancelled = true synchronously before awaiting pending.settled.
        stopRecordedResolve();
      }
      return p;
    };
    const submitPending = client.submitTurn({
      operationId: 'op-pending-stop',
      orderingScope: 'scope-pending',
      sessionId: 'sess-p',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
    });
    await spawnGateEntered;
    const stopPromise = client.stopTurn('op-pending-stop', 'cancel_in_flight');
    await stopRecorded;
    spawnGateRelease();
    serverInternals.handleStopTurn = origHandleStopTurn;
    const [pendingMeta, stopRes] = await Promise.all([submitPending, stopPromise]);
    expect(pendingMeta.status).toBe('stopped');
    expect(stopRes.stopped).toBe(true);
    expect(terminatedPending).toBe(true);

    // A2.4: raising fencingEpoch stops older-generation active operation on that scope.
    terminatedPending = false;
    await client.submitTurn({
      operationId: 'op-gen-1',
      orderingScope: 'scope-gen',
      sessionId: 'sess-g',
      backend: 'codex',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
    });
    await client.submitTurn({
      operationId: 'op-gen-2',
      orderingScope: 'scope-gen',
      sessionId: 'sess-g',
      backend: 'codex',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', '2'],
      cwd: os.tmpdir(),
    });
    expect(terminatedPending).toBe(true);

    // A2.5 & A2.6: corrupt metadata returns 'unknown' (not 'not_received') AND failed/stopped/corrupt
    // operations escalate conservatively to 'uncertain' in SQLite outbox rather than fabricating 'completed'.
    const metaFileFail = fs.readdirSync(journalDir).find((f) => f.includes('op-o4') && f.endsWith('.meta.json'));
    expect(metaFileFail).toBeUndefined();
    const orphanQuery = await client.queryOperation('op-o4', 0);
    expect(orphanQuery.status).toBe('unknown');
    expect(orphanQuery.events?.length).toBe(2);

    const corruptMetaPath = fs.readdirSync(journalDir).find((f) => f.includes('op-pending-stop') && f.endsWith('.meta.json'))!;
    fs.writeFileSync(path.join(journalDir, corruptMetaPath), '{corrupt json', 'utf8');
    const corruptQuery = await client.queryOperation('op-pending-stop', 0);
    expect(corruptQuery.status).toBe('unknown');

    const db = await LatticeDbClient.open(dbPath);
    dbs.push(db);
    for (const [opId, scope] of [['op-fail-spawn', 's1'], ['op-pending-stop', 's2']] as const) {
      await db.enqueueOutbox({
        operationId: opId,
        orderingScope: scope,
        fencingEpoch: 1,
        kind: 'provider_submit',
        requiresConservativeReconciliation: true,
        payloadJson: '{}',
      });
      await db.claimNextOutbox({ leaseOwner: 'dead', leaseMs: 1000, orderingScope: scope });
      await db.markOutboxAcknowledged(opId, { expectedFencingEpoch: 1, leaseOwner: 'dead' });
    }
    const report = await client.reconcileOutboxWithDb(db, { nowMs: Date.now() + 60_000 });
    expect(report.adoptedCompleted).toBe(0);
    // R5: Genuine 'failed' settles to outbox 'failed'; corrupt metadata ('unknown') stays 'uncertain'.
    expect((await db.getOutboxOperation('op-fail-spawn'))?.state).toBe('failed');
    expect((await db.getOutboxOperation('op-pending-stop'))?.state).toBe('uncertain');
    expect(await db.getOutboxResult('op-fail-spawn')).toBeUndefined();
    expect(await db.getOutboxResult('op-pending-stop')).toBeUndefined();
  }, 25_000);

  it('closes R1-R5 and R8: full fingerprint conflict, strict epoch stop failure, pending-start subscribe, restart recovery of running records, failed/stopped settlement, and identity rejection cleanup', async () => {
    const root = mkTemp('lattice-rh-r1r8-');
    const journalDir = path.join(root, 'journal');
    const dbPath = path.join(root, 'lattice.db');

    let refuseStop = false;
    let rejectIdentity = false;
    let holdSpawnResolve: (() => void) | undefined;
    const stubHost: ProcessHost = {
      async spawn(req) {
        if (req.key.includes('op-r4-sub')) {
          await new Promise<void>((r) => { holdSpawnResolve = r; });
        }
        let resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }) => void;
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }>((r) => {
          resolveExit = r;
        });
        return {
          key: req.key,
          policy: { kind: 'turn_managed', onBrokerExit: 'survive_and_reclaim', onServiceExit: 'terminate_tree', cooperativeGraceMs: 1000, holdChildrenAfterNormalExit: true, maxOutputBytes: 1024, allowBreakaway: true, brokerReplaceable: true },
          identity: rejectIdentity
            ? Promise.reject(new Error('simulated identity check failure'))
            : Promise.resolve({ pid: 5555, createdAtNs: '1000', executablePath: process.execPath }),
          exited,
          writeStdin() { /* noop */ },
          endStdin() { /* noop */ },
          async terminateTree() {
            if (refuseStop) return { result: 'refused' };
            resolveExit({ code: 1, signal: null, timedOut: false, stdout: '', stderr: '' });
            return { result: 'ended', remaining: 0 };
          },
          async release() { return 'released'; },
        };
      },
      async inspect() { return { state: 'gone' }; },
      async terminate() { return { state: 'gone' }; },
      async terminateTree() { return { result: 'ended', remaining: 0 }; },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members() { return { attached: false, members: [] }; },
      async release() { return 'released'; },
      health() { return { backend: 'posix-pgid', ready: true }; },
      async shutdown() { /* noop */ },
    };

    const server = new RuntimeHostServer({ journalDir, processHost: stubHost });
    servers.push(server);
    await server.start();

    const client = new RuntimeHostClient({ endpoint: server.endpoint, authToken: server.authToken });
    clients.push(client);
    await client.connect();

    // R1: fingerprint includes epoch, env, extraEnvAllowlist, explicitEnvOverrides, timeoutMs.
    await client.submitTurn({
      operationId: 'op-r1',
      orderingScope: 'scope-r1',
      sessionId: 'sess-r1',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
      env: { FOO: 'a' },
      timeoutMs: 5000,
    });
    // Higher epoch on same operationId -> OPERATION_CONFLICT (must not return old record or bump epoch).
    await expect(client.submitTurn({
      operationId: 'op-r1',
      orderingScope: 'scope-r1',
      sessionId: 'sess-r1',
      backend: 'claude',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
      env: { FOO: 'a' },
      timeoutMs: 5000,
    })).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
    // Different timeoutMs or env on same operationId -> OPERATION_CONFLICT.
    await expect(client.submitTurn({
      operationId: 'op-r1',
      orderingScope: 'scope-r1',
      sessionId: 'sess-r1',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
      env: { FOO: 'b' },
      timeoutMs: 5000,
    })).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });

    // R2: if stopping older-epoch op is refused, advancing epoch FAILS with EPOCH_FENCE_STOP_FAILED and does not spawn.
    refuseStop = true;
    await expect(client.submitTurn({
      operationId: 'op-r2-new-gen',
      orderingScope: 'scope-r1',
      sessionId: 'sess-r1',
      backend: 'claude',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', '2'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'EPOCH_FENCE_STOP_FAILED' });
    expect((await client.queryOperation('op-r2-new-gen')).status).toBe('not_received');
    refuseStop = false;

    // R8: identity failure terminates child and persists 'failed' (never left stuck in 'starting').
    rejectIdentity = true;
    await expect(client.submitTurn({
      operationId: 'op-r8-id-fail',
      orderingScope: 'scope-r8',
      sessionId: 'sess-r8',
      backend: 'codex',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
    })).rejects.toThrow('simulated identity check failure');
    expect((await client.queryOperation('op-r8-id-fail')).status).toBe('failed');
    rejectIdentity = false;

    // R4: subscriber connecting while op is 'starting' receives live 'started' event.
    const liveEvents: RuntimeJournalEvent[] = [];
    const submitR4 = client.submitTurn({
      operationId: 'op-r4-sub',
      orderingScope: 'scope-r4',
      sessionId: 'sess-r4',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
    });
    while (!holdSpawnResolve) await sleep(10);
    const sub = await client.subscribe('op-r4-sub', (evt) => liveEvents.push(evt), 0);
    holdSpawnResolve();
    await submitR4;
    await sleep(50);
    sub.unsubscribe();
    expect(liveEvents.some((e) => e.type === 'started')).toBe(true);

    // R5 + S7.6: stopped turn settles cleanly with distinct hostStatus 'stopped' and acknowledgedAt stamped.
    await client.stopTurn('op-r4-sub', 'user_cancelled');
    await sleep(30);

    const db = await LatticeDbClient.open(dbPath);
    dbs.push(db);
    await db.enqueueOutbox({
      operationId: 'op-r4-sub',
      orderingScope: 'scope-r4',
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
    });
    await db.claimNextOutbox({ leaseOwner: 'dead', leaseMs: 1000, orderingScope: 'scope-r4' });
    // Even if submitting (not yet marked acknowledged), hostStatus 'stopped' stamps acknowledgedAt to distinguish from 'never sent'.
    const repR5 = await client.reconcileOutboxWithDb(db, { nowMs: Date.now() + 60_000 });
    expect(repR5.cancelledStopped).toBe(1);
    expect(repR5.reconciled[0]?.hostStatus).toBe('stopped');
    const settledStopped = await db.getOutboxOperation('op-r4-sub');
    expect(settledStopped?.state).toBe('cancelled');
    expect(settledStopped?.acknowledgedAt).toBeTruthy();
    expect(settledStopped?.error).toContain('stopped partway');

    // R3: simulate an abrupt host crash where 'op-r1' remains persisted as 'running' -> new host reconciles it to 'unknown'.
    refuseStop = true;
    client.disconnect();
    await server.close();
    refuseStop = false;
    const restartedServer = new RuntimeHostServer({ journalDir, processHost: stubHost });
    servers.push(restartedServer);
    await restartedServer.start();
    const client2 = new RuntimeHostClient({ endpoint: restartedServer.endpoint, authToken: restartedServer.authToken });
    clients.push(client2);
    await client2.connect();
    const afterRestart = await client2.queryOperation('op-r1');
    expect(afterRestart.status).toBe('unknown');
    expect(afterRestart.meta?.error).toContain('restarted');
  }, 25_000);

  it('closes S4 and S6: requires observed exit, quarantines scope across old/new epochs and restarts, and cleans activeOps after refused identity-fail terminate', async () => {
    const dir = mkTemp('lattice-rh-s4-s6-');
    const journalDir = path.join(dir, 'journal');
    const exitResolvers = new Map<string, () => void>();
    let termMode: 'remaining' | 'refused' | 'ended' = 'remaining';
    let rejectNextIdentity = false;

    const stubHost: ProcessHost = {
      async spawn(req) {
        let resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }) => void;
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }>((r) => {
          resolveExit = r;
        });
        exitResolvers.set(req.key, () => resolveExit({ code: 1, signal: null, timedOut: false, stdout: '', stderr: '' }));
        const rejectId = rejectNextIdentity;
        rejectNextIdentity = false;
        return {
          key: req.key,
          policy: { kind: 'turn_managed', onBrokerExit: 'survive_and_reclaim', onServiceExit: 'terminate_tree', cooperativeGraceMs: 1000, holdChildrenAfterNormalExit: true, maxOutputBytes: 1024, allowBreakaway: true, brokerReplaceable: true },
          identity: rejectId
            ? Promise.reject(new Error('identity fail s6'))
            : Promise.resolve({ pid: 7777, createdAtNs: '2000', executablePath: process.execPath }),
          exited,
          writeStdin() { /* noop */ },
          endStdin() { /* noop */ },
          async terminateTree() {
            if (termMode === 'remaining') return { result: 'remaining', remaining: 1 };
            if (termMode === 'refused') return { result: 'refused' };
            resolveExit({ code: 1, signal: null, timedOut: false, stdout: '', stderr: '' });
            return { result: 'ended', remaining: 0 };
          },
          async release() { return 'released'; },
        };
      },
      async inspect() { return { state: 'gone' }; },
      async terminate() { return { state: 'gone' }; },
      async terminateTree() { return { result: 'ended', remaining: 0 }; },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members() { return { attached: false, members: [] }; },
      async release() { return 'released'; },
      health() { return { backend: 'posix-pgid', ready: true }; },
      async shutdown() { /* noop */ },
    };

    const server = new RuntimeHostServer({ journalDir, processHost: stubHost });
    servers.push(server);
    await server.start();
    const client = new RuntimeHostClient({ endpoint: server.endpoint, authToken: server.authToken });
    clients.push(client);
    await client.connect();

    // S4: start op at epoch 1; when terminateTree reports remaining: 1, epoch 2 fails AND quarantines the scope.
    await client.submitTurn({
      operationId: 'op-s4-1',
      orderingScope: 'scope-s4',
      sessionId: 'sess-s4',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
    });
    await expect(client.submitTurn({
      operationId: 'op-s4-2',
      orderingScope: 'scope-s4',
      sessionId: 'sess-s4',
      backend: 'claude',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', '2'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'EPOCH_FENCE_STOP_FAILED' });

    // Both old-epoch (1) and new-epoch (2) requests are now refused while quarantined.
    await expect(client.submitTurn({
      operationId: 'op-s4-old',
      orderingScope: 'scope-s4',
      sessionId: 'sess-s4',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', 'old'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED' });

    // Persist check: a restarted host loading the persisted quarantine state STILL refuses the quarantined scope.
    const restartedJournalDir = path.join(path.dirname(journalDir), 'journal-restarted-copy');
    fs.cpSync(journalDir, restartedJournalDir, { recursive: true });
    fs.rmSync(path.join(restartedJournalDir, 'runtime-host.lock'), { force: true });
    const restarted = new RuntimeHostServer({ journalDir: restartedJournalDir, processHost: stubHost });
    servers.push(restarted);
    await restarted.start();
    const restartedClient = new RuntimeHostClient({ endpoint: restarted.endpoint, authToken: restarted.authToken });
    clients.push(restartedClient);
    await restartedClient.connect();
    await expect(restartedClient.submitTurn({
      operationId: 'op-s4-after-restart',
      orderingScope: 'scope-s4',
      sessionId: 'sess-s4',
      backend: 'claude',
      fencingEpoch: 3,
      executablePath: process.execPath,
      args: ['-e', '3'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED' });

    // T4: Root exit alone MUST NOT clear quarantine when descendants remained (`remaining: 1`).
    termMode = 'ended';
    expect(exitResolvers.has('runtime-op:op-s4-1')).toBe(true);
    exitResolvers.get('runtime-op:op-s4-1')!();
    await sleep(30);
    await expect(client.submitTurn({
      operationId: 'op-s4-2-retry',
      orderingScope: 'scope-s4',
      sessionId: 'sess-s4',
      backend: 'claude',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', '2'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED' });

    // S6: identity failure + refused terminate leaves activeOps until handle.exited fires, which MUST delete activeOps
    // even though exitRecorded is already true (so epoch 2 is NOT permanently wedged).
    termMode = 'refused';
    rejectNextIdentity = true;
    await expect(client.submitTurn({
      operationId: 'op-s6-id',
      orderingScope: 'scope-s6',
      sessionId: 'sess-s6',
      backend: 'codex',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
    })).rejects.toThrow('identity fail s6');
    // Process eventually exits on its own -> activeOps must be cleared even with exitRecorded=true.
    expect(exitResolvers.has('runtime-op:op-s6-id')).toBe(true);
    exitResolvers.get('runtime-op:op-s6-id')!();
    await sleep(30);
    termMode = 'ended';
    const metaS6Next = await client.submitTurn({
      operationId: 'op-s6-next',
      orderingScope: 'scope-s6',
      sessionId: 'sess-s6',
      backend: 'codex',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', '2'],
      cwd: os.tmpdir(),
    });
    expect(metaS6Next.status).toBe('running');
  }, 25_000);

  it('closes T3 and T5: rejected exit observation is never treated as stopped and corrupt quarantine file fails closed', async () => {
    const dir = mkTemp('lattice-rh-t3-t5-');
    const journalDir = path.join(dir, 'journal');

    let rejectExitFn: ((err: Error) => void) | undefined;
    const stubHost: ProcessHost = {
      async spawn(req) {
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }>((_, reject) => {
          rejectExitFn = reject;
        });
        return {
          key: req.key,
          policy: { kind: 'turn_managed', onBrokerExit: 'survive_and_reclaim', onServiceExit: 'terminate_tree', cooperativeGraceMs: 1000, holdChildrenAfterNormalExit: true, maxOutputBytes: 1024, allowBreakaway: true, brokerReplaceable: true },
          identity: Promise.resolve({ pid: 8888, createdAtNs: '3000', executablePath: process.execPath }),
          exited,
          writeStdin() { /* noop */ },
          endStdin() { /* noop */ },
          async terminateTree() {
            // Simulate Node child 'error' event on failed kill (rejects `exited` without proving exit).
            rejectExitFn?.(new Error('kill EPERM'));
            return { result: 'ended', remaining: 0 };
          },
          async release() { return 'released'; },
        };
      },
      async inspect() { return { state: 'gone' }; },
      async terminate() { return { state: 'gone' }; },
      async terminateTree() { return { result: 'ended', remaining: 0 }; },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members() { return { attached: false, members: [] }; },
      async release() { return 'released'; },
      health() { return { backend: 'posix-pgid', ready: true }; },
      async shutdown() { /* noop */ },
    };

    const server = new RuntimeHostServer({ journalDir, processHost: stubHost });
    servers.push(server);
    await server.start();
    const client = new RuntimeHostClient({ endpoint: server.endpoint, authToken: server.authToken });
    clients.push(client);
    await client.connect();

    // T3: rejected `handle.exited` must NOT be reported as stopped and must NOT drop the active op.
    await client.submitTurn({
      operationId: 'op-t3-1',
      orderingScope: 'scope-t3',
      sessionId: 'sess-t3',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
    });
    const stopRes = await client.stopTurn('op-t3-1', 'stop_t3');
    expect(stopRes.stopped).toBe(false);
    expect(stopRes.result).toBe('exit_not_observed');
    expect((await client.queryOperation('op-t3-1')).status).toBe('unknown');

    // Because activeOps was NOT dropped on the rejected exit, advancing the epoch MUST fail and quarantine the scope.
    await expect(client.submitTurn({
      operationId: 'op-t3-2',
      orderingScope: 'scope-t3',
      sessionId: 'sess-t3',
      backend: 'claude',
      fencingEpoch: 2,
      executablePath: process.execPath,
      args: ['-e', '2'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'EPOCH_FENCE_STOP_FAILED' });

    await expect(client.submitTurn({
      operationId: 'op-t3-3',
      orderingScope: 'scope-t3',
      sessionId: 'sess-t3',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '3'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED' });

    // T5: corrupt `fenced-scopes.json` must fail closed and refuse submissions on ALL scopes.
    const corruptJournalDir = path.join(dir, 'corrupt-journal');
    fs.mkdirSync(corruptJournalDir, { recursive: true });
    fs.writeFileSync(path.join(corruptJournalDir, 'fenced-scopes.json'), '{not-valid-json', 'utf8');

    const corruptServer = new RuntimeHostServer({ journalDir: corruptJournalDir, processHost: stubHost });
    servers.push(corruptServer);
    await corruptServer.start();
    const corruptClient = new RuntimeHostClient({ endpoint: corruptServer.endpoint, authToken: corruptServer.authToken });
    clients.push(corruptClient);
    await corruptClient.connect();

    await expect(corruptClient.submitTurn({
      operationId: 'op-t5-blocked',
      orderingScope: 'scope-fresh',
      sessionId: 'sess-t5',
      backend: 'codex',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: os.tmpdir(),
    })).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED' });
  }, 25_000);

  it('boots out-of-process child host via SupervisedRuntimeHostClient with clean isMain, auth enforcement, live stdout/stderr streaming, and confirmed cancel + resource release', async () => {
    // Importing host-process.ts in tests must NEVER trigger isRuntimeHostMain().
    expect(isRuntimeHostMain()).toBe(false);

    const root = mkTemp('lattice-rh-supervised-live-');
    const journalDir = path.join(root, 'journal');
    const sup = new SupervisedRuntimeHostClient({
      journalDir,
      backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid',
    });
    supervisedClients.push(sup);
    await sup.start();

    expect(sup.connected).toBe(true);
    const desc = sup.getConnectionDescriptor()!;
    expect(desc.endpoint).toBeTruthy();
    expect(desc.authToken.length).toBeGreaterThanOrEqual(64);

    // Wrong auth token against the real out-of-process child is rejected fail-closed.
    const intruder = new RuntimeHostClient({ endpoint: desc.endpoint, authToken: 'f'.repeat(64) });
    clients.push(intruder);
    await expect(intruder.connect()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    // Continuous live stdout & stderr streaming: verify chunks arrive BEFORE process exit.
    const streamed: Array<{ type: string; text: string; atMs: number }> = [];
    let completedAtMs = 0;
    const opLive = 'op-live-stream-1';
    const sub = await sup.subscribe(opLive, (evt) => {
      if (evt.type === 'stdout' || evt.type === 'stderr') {
        const text = String((evt.payload as { text?: string }).text ?? '');
        streamed.push({ type: evt.type, text, atMs: Date.now() });
      }
      if (evt.type === 'completed') {
        completedAtMs = Date.now();
      }
    }, 0);

    await sup.submitTurn({
      operationId: opLive,
      orderingScope: 'scope-live-stream',
      sessionId: 'sess-live',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: [
        '-e',
        [
          'process.stdout.write("LIVE_CHUNK_1\\n");',
          'setTimeout(() => { process.stderr.write("LIVE_ERR_1\\n"); }, 120);',
          'setTimeout(() => { process.stdout.write("LIVE_CHUNK_2\\n"); process.exit(0); }, 280);',
        ].join(' '),
      ],
      cwd: os.tmpdir(),
      timeoutMs: 10_000,
    });

    const waitDeadline = Date.now() + 8_000;
    while (completedAtMs === 0 && Date.now() < waitDeadline) {
      await sleep(25);
    }
    sub.unsubscribe();

    expect(completedAtMs).toBeGreaterThan(0);
    const chunk1 = streamed.find((s) => s.type === 'stdout' && s.text.includes('LIVE_CHUNK_1'));
    const err1 = streamed.find((s) => s.type === 'stderr' && s.text.includes('LIVE_ERR_1'));
    const chunk2 = streamed.find((s) => s.type === 'stdout' && s.text.includes('LIVE_CHUNK_2'));
    expect(chunk1).toBeDefined();
    expect(err1).toBeDefined();
    expect(chunk2).toBeDefined();
    // Chunk 1 MUST arrive before completion (proving live streaming rather than exit-only batching).
    expect(chunk1!.atMs).toBeLessThan(completedAtMs);

    const queriedLive = await sup.queryOperation(opLive);
    expect(queriedLive.status).toBe('completed');
    expect(queriedLive.meta?.executionEnded).toBe(true);
    expect(queriedLive.meta?.resourceState).toBe('resources_released');

    // Cancel/interrupt a live long-running child and confirm executionEnded + resourcesReleased + dead PID.
    const opCancel = 'op-live-cancel-1';
    const cancelMeta = await sup.submitTurn({
      operationId: opCancel,
      orderingScope: 'scope-live-cancel',
      sessionId: 'sess-cancel',
      backend: 'codex',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', 'console.log("LONG_RUNNING"); setInterval(() => {}, 1000);'],
      cwd: os.tmpdir(),
      timeoutMs: 20_000,
    });
    expect(cancelMeta.pid).toBeGreaterThan(0);

    const stopRes = await sup.stopTurn(opCancel, 'user_interrupt');
    expect(stopRes.stopped).toBe(true);
    expect(stopRes.executionEnded).toBe(true);
    expect(stopRes.resourcesReleased).toBe(true);

    const pidDeadline = Date.now() + 4_000;
    while (Date.now() < pidDeadline && cancelMeta.pid && isPidAlive(cancelMeta.pid)) {
      await sleep(40);
    }
    expect(isPidAlive(cancelMeta.pid!)).toBe(false);

    const summary = sup.getSanitizedSummary();
    const serialized = JSON.stringify(summary);
    expect(summary.connected).toBe(true);
    expect(summary.inProcess).toBe(false);
    expect(summary.survivesServiceRestart).toBe(false);
    expect(serialized).not.toContain(desc.endpoint);
    expect(serialized).not.toContain(desc.authToken);
    expect(serialized).not.toContain(String(cancelMeta.pid));
    expect(Object.keys(summary).sort()).toEqual([
      'activeTurnCount',
      'connected',
      'inProcess',
      'quarantinedScopeCount',
      'survivesServiceRestart',
      'uncertainCount',
    ]);
  }, 30_000);

  it('survives simulated service restart via replacement SupervisedRuntimeHostClient, replays NDJSON journal, and surfaces uncertain + quarantined scopes in sanitized summary', async () => {
    const root = mkTemp('lattice-rh-restart-');
    const journalDir = path.join(root, 'journal');
    const dbPath = path.join(root, 'lattice.db');

    const db = await LatticeDbClient.open(dbPath);
    dbs.push(db);

    const clientA = new SupervisedRuntimeHostClient({
      journalDir,
      backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid',
    });
    supervisedClients.push(clientA);
    await clientA.start();
    const desc = clientA.getConnectionDescriptor()!;

    const opComplete = 'op-restart-complete';
    const opUncertain = 'op-restart-uncertain';
    await db.enqueueOutbox({
      operationId: opComplete,
      orderingScope: 'scope-restart-1',
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: JSON.stringify({ prompt: 'survive restart' }),
    });
    await db.claimNextOutbox({ leaseOwner: 'svc-old', leaseMs: 10_000, orderingScope: 'scope-restart-1' });
    await db.markOutboxAcknowledged(opComplete, { expectedFencingEpoch: 1, leaseOwner: 'svc-old' });

    // Enqueue a second acknowledged op that will have corrupt host metadata -> conservative 'uncertain'.
    await db.enqueueOutbox({
      operationId: opUncertain,
      orderingScope: 'scope-restart-2',
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: JSON.stringify({ prompt: 'uncertain' }),
    });
    await db.claimNextOutbox({ leaseOwner: 'svc-old', leaseMs: 10_000, orderingScope: 'scope-restart-2' });
    await db.markOutboxAcknowledged(opUncertain, { expectedFencingEpoch: 1, leaseOwner: 'svc-old' });

    // Seed a corrupt meta file for opUncertain in journalDir so the host reports status: 'unknown'.
    const journalHelper = new RuntimeEventJournal(journalDir);
    journalHelper.appendEvent(opUncertain, 'accepted', { step: 1 });

    await clientA.submitTurn({
      operationId: opComplete,
      orderingScope: 'scope-restart-1',
      sessionId: 'sess-restart',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', 'setTimeout(() => { console.log("RESTART_SURVIVED_OK"); process.exit(0); }, 350);'],
      cwd: os.tmpdir(),
      timeoutMs: 10_000,
    });

    // Simulate service restart: detach Client A while leaving the out-of-process host running!
    await clientA.shutdown({ leaveHostRunning: true });
    expect(clientA.connected).toBe(false);

    // Wait for turn to finish in the still-running out-of-process host.
    await sleep(600);

    // Brand-new replacement client attaches to the running out-of-process host!
    const clientB = new SupervisedRuntimeHostClient({
      journalDir,
      attachExisting: desc,
    });
    supervisedClients.push(clientB);
    await clientB.start();
    expect(clientB.connected).toBe(true);

    const replayed: RuntimeJournalEvent[] = [];
    const sub = await clientB.subscribe(opComplete, (evt) => replayed.push(evt), 0);
    await sleep(100);
    sub.unsubscribe();
    expect(replayed.some((e) => e.type === 'completed')).toBe(true);

    const report = await clientB.reconcileOnStartup(db, { nowMs: Date.now() + 60_000 });
    expect(report.adoptedCompleted).toBe(1);
    expect(report.remainedUncertain).toBe(1);
    expect((await db.getOutboxOperation(opComplete))?.state).toBe('completed');
    expect((await db.getOutboxOperation(opUncertain))?.state).toBe('uncertain');

    const summary = clientB.getSanitizedSummary();
    expect(summary.connected).toBe(true);
    expect(summary.inProcess).toBe(false);
    expect(summary.survivesServiceRestart).toBe(false);
    expect(summary.uncertainCount).toBeGreaterThanOrEqual(1);

    // Verify quarantined scope persistence surfaces cleanly in getSanitizedSummary().quarantinedScopeCount.
    const qJournalDir = path.join(root, 'quarantine-journal');
    const qJournal = new RuntimeEventJournal(qJournalDir);
    qJournal.saveQuarantinedScopes(new Map([['scope-q-1', { blockedEpoch: 2, reason: 'unconfirmed stop', unconfirmedDescendants: true }]]));
    const qClient = new SupervisedRuntimeHostClient({
      journalDir: qJournalDir,
      backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid',
    });
    supervisedClients.push(qClient);
    await qClient.start();
    const qSummary = qClient.getSanitizedSummary();
    expect(qSummary.connected).toBe(true);
    expect(qSummary.quarantinedScopeCount).toBe(1);
    await expect(
      qClient.submitTurn({
        operationId: 'op-q-blocked',
        orderingScope: 'scope-q-1',
        sessionId: 'sess-q',
        backend: 'claude',
        fencingEpoch: 3,
        executablePath: process.execPath,
        args: ['-e', '1'],
        cwd: os.tmpdir(),
      }),
    ).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED' });

    // Verify sanitizeRuntimeHostReason strips pipe names, PIDs, tokens, and secrets.
    const fakeToken = 'a'.repeat(64);
    const cleaned = sanitizeRuntimeHostReason(
      `Failed on \\\\.\\pipe\\lattice-runtime-host-1234 pid=9988 token=${fakeToken} key=sk-ant-api03-1234567890abcdefghijklmnop`,
      fakeToken,
    );
    expect(cleaned).not.toContain('\\\\.\\pipe\\');
    expect(cleaned).not.toContain('9988');
    expect(cleaned).not.toContain(fakeToken);
    expect(cleaned).not.toContain('sk-ant-api03-1234567890abcdefghijklmnop');
  }, 30_000);

  it('A2-1: enforces one host per journal folder (HOST_LOCKED) and auto-exits when parent process dies (zero orphan)', async () => {
    const root = mkTemp('lattice-rh-a21-');
    const journalDir = path.join(root, 'journal');

    // 1. Single-host exclusive lock: a second host on the same journalDir is refused cleanly.
    const host1 = new SupervisedRuntimeHostClient({ journalDir, backend: 'auto' });
    supervisedClients.push(host1);
    await host1.start();
    expect(host1.connected).toBe(true);
    expect(host1.getSanitizedSummary().survivesServiceRestart).toBe(false);
    expect(fs.existsSync(path.join(journalDir, 'runtime-host.lock'))).toBe(true);

    const host2 = new SupervisedRuntimeHostClient({ journalDir, backend: 'auto' });
    supervisedClients.push(host2);
    await host2.start();
    expect(host2.connected).toBe(false);
    expect(host2.fallbackReason).toBeTruthy();

    // Also verify in-process RuntimeHostServer refuses with HOST_LOCKED while host1 holds the lock.
    const dupServer = new RuntimeHostServer({ journalDir });
    await expect(dupServer.start()).rejects.toMatchObject({ code: 'HOST_LOCKED' });

    // Once host1 shuts down cleanly, its lock is released and a new host can start on the same journalDir.
    await host1.shutdown();
    expect(fs.existsSync(path.join(journalDir, 'runtime-host.lock'))).toBe(false);
    const host3 = new SupervisedRuntimeHostClient({ journalDir, backend: 'auto' });
    supervisedClients.push(host3);
    await host3.start();
    expect(host3.connected).toBe(true);
    await host3.shutdown();

    // 2. Real two-process parent-death watchdog: kill a parent helper abruptly and prove its runtime host exits cleanly.
    const orphanDir = path.join(root, 'orphan-journal');
    const hostPidFile = path.join(root, 'host-pid.txt');
    const parentScript = path.join(root, 'parent-helper.mjs');
    const hostModuleUrl = new URL('./host-process.ts', import.meta.url).href;
    fs.writeFileSync(
      parentScript,
      [
        "import fs from 'node:fs';",
        "import { registerHooks } from 'node:module';",
        "import { fileURLToPath } from 'node:url';",
        "import { spawn } from 'node:child_process';",
        `const journalDir = ${JSON.stringify(orphanDir)};`,
        `const pidFile = ${JSON.stringify(hostPidFile)};`,
        `const hostFile = fileURLToPath(${JSON.stringify(hostModuleUrl)});`,
        `const endpoint = process.platform === 'win32' ? '\\\\\\\\.\\\\pipe\\\\lattice-rh-orphan-' + process.pid + '-' + Date.now() : journalDir + '/orphan.sock';`,
        "const authToken = 'b'.repeat(64);",
        `const tsxUrl = ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href)};`,
        "const child = spawn(process.execPath, ['--import', tsxUrl, hostFile], {",
        "  stdio: ['ignore', 'pipe', 'pipe'],",
        "  windowsHide: true,",
        "  env: {",
        "    ...process.env,",
        "    LATTICE_RUNTIME_HOST_ENDPOINT: endpoint,",
        "    LATTICE_RUNTIME_HOST_AUTH: authToken,",
        "    LATTICE_RUNTIME_HOST_JOURNAL_DIR: journalDir,",
        "    LATTICE_RUNTIME_HOST_DATA_DIR: journalDir,",
        "    LATTICE_RUNTIME_HOST_BACKEND: 'auto',",
        "    LATTICE_RUNTIME_HOST_PARENT_PID: String(process.pid),",
        "    LATTICE_RUNTIME_HOST_PARENT_POLL_MS: '80',",
        "  },",
        "});",
        "child.stdout.on('data', (buf) => {",
        "  if (buf.toString('utf8').includes('\"ready\":true')) {",
        "    fs.writeFileSync(pidFile, String(child.pid), 'utf8');",
        "  }",
        "});",
        "setInterval(() => {}, 1000);",
      ].join('\n'),
      'utf8',
    );

    const { spawn: spawnChild } = await import('node:child_process');
    const parentProc = spawnChild(process.execPath, [parentScript], { stdio: 'ignore', windowsHide: true });
    let spawnedHostPid = 0;
    try {
      const waitReadyUntil = Date.now() + 15_000;
      while (!fs.existsSync(hostPidFile) && Date.now() < waitReadyUntil) {
        await sleep(50);
      }
      expect(fs.existsSync(hostPidFile)).toBe(true);
      spawnedHostPid = Number(fs.readFileSync(hostPidFile, 'utf8').trim());
      expect(spawnedHostPid).toBeGreaterThan(0);
      expect(isPidAlive(spawnedHostPid)).toBe(true);
      expect(fs.existsSync(path.join(orphanDir, 'runtime-host.lock'))).toBe(true);

      // Kill parent abruptly without shutting down its child runtime host.
      parentProc.kill('SIGKILL');
      const deadline = Date.now() + 8_000;
      while ((isPidAlive(spawnedHostPid) || fs.existsSync(path.join(orphanDir, 'runtime-host.lock'))) && Date.now() < deadline) {
        await sleep(60);
      }
      expect(isPidAlive(spawnedHostPid)).toBe(false);
      // Even if a stale lock were left by an OS crash, a new host must acquire it cleanly; here the watchdog removed it.
      const replacement = new SupervisedRuntimeHostClient({ journalDir: orphanDir, backend: 'auto' });
      supervisedClients.push(replacement);
      await replacement.start();
      expect(replacement.connected).toBe(true);
      await replacement.shutdown();
    } finally {
      try { parentProc.kill('SIGKILL'); } catch { /* already dead */ }
      if (spawnedHostPid > 0 && isPidAlive(spawnedHostPid)) {
        try { process.kill(spawnedHostPid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }
  }, 45_000);

  it('A2-2: tests default auto backend directly and reports release_unconfirmed whenever release cannot be confirmed', async () => {
    const root = mkTemp('lattice-rh-a22-');
    const autoJournal = path.join(root, 'auto-journal');

    // 1. Default backend='auto' (never forcing rust-broker-5b or posix-pgid).
    const autoClient = new SupervisedRuntimeHostClient({ journalDir: autoJournal, backend: 'auto' });
    supervisedClients.push(autoClient);
    await autoClient.start();
    expect(autoClient.connected).toBe(true);
    const status = await autoClient.getHostStatus();
    expect(status.processBackend).toBe(process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid');

    // A turn that stays alive long enough to attach Win32 job custody confirms resources_released on Windows Rust broker;
    // on POSIX live stream (no kernel job handle), it must honestly report release_unconfirmed.
    await autoClient.submitTurn({
      operationId: 'op-a22-auto-live',
      orderingScope: 'scope-a22-auto',
      sessionId: 'sess-a22-auto',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', 'setTimeout(() => { console.log("AUTO_BACKEND_OK"); process.exit(0); }, 250);'],
      cwd: os.tmpdir(),
      timeoutMs: 10_000,
    });
    const waitUntil = Date.now() + 10_000;
    let q = await autoClient.queryOperation('op-a22-auto-live');
    while (q.status === 'starting' || q.status === 'running') {
      if (Date.now() >= waitUntil) break;
      await sleep(50);
      q = await autoClient.queryOperation('op-a22-auto-live');
    }
    expect(q.status).toBe('completed');
    expect(q.meta?.executionEnded).toBe(true);
    if (status.processBackend === 'rust-broker-5b') {
      expect(q.meta?.resourceState).toBe('resources_released');
    } else {
      expect(q.meta?.resourceState).toBe('release_unconfirmed');
    }

    // 2. Unconfirmed release ('detached' or 'kept') MUST report release_unconfirmed, never inferred 'resources_released'.
    const unconfirmedJournal = path.join(root, 'unconfirmed-journal');
    const detachedStubHost: ProcessHost = {
      async spawn(req) {
        return {
          key: req.key,
          policy: { kind: 'turn_managed', onBrokerExit: 'survive_and_reclaim', onServiceExit: 'terminate_tree', cooperativeGraceMs: 1000, holdChildrenAfterNormalExit: true, maxOutputBytes: 1024, allowBreakaway: true, brokerReplaceable: true },
          identity: Promise.resolve({ pid: 7777, createdAtNs: '1000', executablePath: process.execPath }),
          exited: Promise.resolve({ code: 0, signal: null, timedOut: false, stdout: 'DONE\n', stderr: '' }),
          writeStdin() { /* noop */ },
          endStdin() { /* noop */ },
          async terminateTree() { return { result: 'ended', remaining: 0 }; },
          async release() { return 'detached'; },
        };
      },
      async inspect() { return { state: 'gone' }; },
      async terminate() { return { state: 'gone' }; },
      async terminateTree() { return { result: 'ended', remaining: 0 }; },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members() { return { attached: false, members: [] }; },
      async release() { return 'detached'; },
      health() { return { backend: 'powershell-fallback', ready: true }; },
      async shutdown() { /* noop */ },
    };
    const unconfirmedServer = new RuntimeHostServer({ journalDir: unconfirmedJournal, processHost: detachedStubHost });
    servers.push(unconfirmedServer);
    await unconfirmedServer.start();
    const unconfirmedClient = new RuntimeHostClient({ endpoint: unconfirmedServer.endpoint, authToken: unconfirmedServer.authToken });
    clients.push(unconfirmedClient);
    await unconfirmedClient.connect();
    await unconfirmedClient.submitTurn({
      operationId: 'op-a22-detached',
      orderingScope: 'scope-a22-detached',
      sessionId: 'sess-a22-detached',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '0'],
      cwd: os.tmpdir(),
    });
    await sleep(80);
    const detachedQuery = await unconfirmedClient.queryOperation('op-a22-detached');
    expect(detachedQuery.status).toBe('completed');
    expect(detachedQuery.meta?.executionEnded).toBe(true);
    expect(detachedQuery.meta?.resourceState).toBe('release_unconfirmed');
  }, 30_000);

  it('discards __LATTICE_EVENT__ scraping and serves protocol-real session RPCs, respondControl, and turn-scoped host_tool_call', async () => {
    // 1. Verify zero references to discarded __LATTICE_EVENT__ prefix or fake stdin approval_response/input_response.
    const srcFiles = fs.readdirSync(THIS_DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    for (const file of srcFiles) {
      const src = fs.readFileSync(path.join(THIS_DIR, file), 'utf8');
      expect(src).not.toContain('__LATTICE_EVENT__');
      expect(src).not.toContain('LATTICE_STRUCTURED_EVENT_PREFIX');
      expect(src).not.toContain('approval_response');
      expect(src).not.toContain('input_response');
    }

    // 2. Verify registerSessionDriver + typed session RPCs over authenticated IPC.
    const journalDir = mkTemp('lattice-rh-session-rpc-');
    const server = new RuntimeHostServer({
      journalDir,
      processHostOptions: { backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid' },
    });
    servers.push(server);

    let cancelCalled = false;
    server.registerSessionDriver({
      id: 'codex',
      lifecycle: 'per-turn',
      capabilities: {
        streaming: true,
        cooperativeStop: true,
        interactiveApprovals: true,
        interactiveQuestions: false,
        hostTools: true,
        mcpGating: true,
        mcpReadOnly: false,
        attachments: true,
        directImages: false,
        toolPictures: false,
        nativeTitleSync: true,
        ephemeralHelperMode: true,
        backgroundTasks: false,
        subagents: false,
        fork: false,
        rewind: false,
        compact: false,
        confinementModes: ['project-restricted', 'standard-local'],
      },
      async respondControl() { return { accepted: true, state: 'resolved' }; },
      async renameTitle(_sid, title) { return { synced: true, title }; },
      async openSession(spec) {
        let resolveCancel: (() => void) | undefined;
        return {
          sessionId: spec.sessionId,
          provider: spec.provider,
          lifecycle: 'per-turn',
          visibility: spec.visibility,
          capabilities: {
            streaming: true,
            cooperativeStop: true,
            interactiveApprovals: true,
            interactiveQuestions: false,
            hostTools: true,
            mcpGating: true,
            mcpReadOnly: false,
            attachments: true,
            directImages: false,
            toolPictures: false,
            nativeTitleSync: true,
            ephemeralHelperMode: true,
            backgroundTasks: false,
            subagents: false,
            fork: false,
            rewind: false,
            compact: false,
            confinementModes: ['project-restricted', 'standard-local'],
          },
          async dispatchTurn(input, sink) {
            if (input.text === 'HOLD_FOR_CANCEL') {
              await new Promise<void>((r) => { resolveCancel = r; });
              return {
                operationId: input.operationId,
                state: 'interrupted',
                executionEnded: true,
                resourceState: 'resources_released',
              };
            }
            const toolRes = await sink.invokeHostTool!({
              callId: 'call-1',
              toolName: 'check_status',
              input: { target: 'repo' },
            });
            let decision = '';
            await new Promise<void>((r) => {
              const control = {
                requestId: 'req-ctrl-1',
                sessionId: spec.sessionId,
                operationId: input.operationId,
                kind: 'approval',
                title: 'Apply patch',
                detail: 'Apply patch to file',
                scope: 'workspace',
                decisions: ['allow-once', 'deny'],
                createdAt: new Date().toISOString(),
              } as const;
              sink.requestControl!(
                control,
                async (resp) => {
                  decision = resp.decision;
                  r();
                  return { accepted: true, state: 'resolved' };
                },
              );
              sink.requestControl!({ ...control, title: 'Duplicate' }, async () => {
                throw new Error('A duplicate must never replace or consume the first callback.');
              });
            });
            return {
              operationId: input.operationId,
              state: 'finished',
              text: `${decision}:${toolRes.text}`,
              executionEnded: true,
              resourceState: 'resources_released',
            };
          },
          async cancelTurn() {
            cancelCalled = true;
            resolveCancel?.();
            return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
          },
          async close() { /* noop */ },
        };
      },
    });

    await server.start();

    const client = new RuntimeHostClient({ endpoint: server.endpoint, authToken: server.authToken, clientId: 'owner-client' });
    const otherClient = new RuntimeHostClient({ endpoint: server.endpoint, authToken: server.authToken, clientId: 'other-client' });
    clients.push(client, otherClient);
    await client.connect();
    await otherClient.connect();

    const acq = await client.acquireSession({
      sessionId: 'sess-rh-1',
      provider: 'codex',
      cwd: os.tmpdir(),
      visibility: 'ephemeral-helper',
      confinement: 'project-restricted',
      openIfMissing: true,
    });
    expect(acq.open).toBe(true);
    expect(acq.lifecycle).toBe('per-turn');
    expect(acq.visibility).toBe('ephemeral-helper');

    expect(await client.renameSession({ sessionId: 'sess-rh-1', title: 'Renamed' })).toEqual({ synced: true, title: 'Renamed' });

    let otherTriedRespondHostTool = false;
    const unbindTool = client.registerHostToolHandler('op-rpc-1', async (call) => {
      // Prove another authenticated client CANNOT spoof respondHostTool for this turn!
      await expect(
        otherClient.respondHostTool({
          callId: call.callId,
          operationId: call.operationId,
          sessionId: call.sessionId,
          success: true,
          text: 'spoofed',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN_HOST_TOOL_CALLER' });
      otherTriedRespondHostTool = true;
      return { success: true, text: `ok:${call.toolName}` };
    });

    let controlReady!: () => void;
    const controlPromise = new Promise<void>((r) => { controlReady = r; });
    const sub = await client.subscribe('op-rpc-1', (evt) => {
      const p = evt.payload as Record<string, unknown> | undefined;
      if (evt.type === 'progress' && p?.kind === 'control_request') {
        controlReady();
      }
    });

    await client.dispatchSessionTurn({
      operationId: 'op-rpc-1',
      orderingScope: 'scope-rpc-1',
      sessionId: 'sess-rh-1',
      fencingEpoch: 1,
      text: 'Run task',
      hostToolNames: ['check_status'],
    });

    await controlPromise;
    expect(otherTriedRespondHostTool).toBe(true);
    const pending = { operationId: 'op-rpc-1', sessionId: 'sess-rh-1', requestId: 'req-ctrl-1', decision: 'deny' } as const;
    await expect(client.respondControl({ ...pending, sessionId: 'different' })).rejects.toMatchObject({ code: 'CONTROL_SCOPE_MISMATCH' });
    await expect(client.respondControl({ ...pending, operationId: 'different' })).rejects.toMatchObject({ code: 'CONTROL_NOT_FOUND' });
    await expect(otherClient.respondControl(pending)).rejects.toMatchObject({ code: 'FORBIDDEN_CONTROL_CALLER' });
    const ctrlRes = await client.respondControl({
      operationId: 'op-rpc-1',
      sessionId: 'sess-rh-1',
      requestId: 'req-ctrl-1',
      decision: 'allow-once',
    });
    expect(ctrlRes).toEqual({ accepted: true, state: 'resolved' });

    await sleep(80);
    sub.unsubscribe();
    unbindTool();

    const q = await client.queryOperation('op-rpc-1', 0);
    expect(q.status).toBe('completed');
    expect((q.meta?.resultPayload as { text?: string })?.text).toBe('allow-once:ok:check_status');

    const payloads = q.events?.map((event) => event.payload);
    expect(payloads).toContainEqual(expect.objectContaining({ kind: 'diagnostic', text: expect.stringContaining('already pending') }));
    expect(payloads?.filter((p) => (p as { kind?: string })?.kind === 'control_request')).toHaveLength(1);
    // Cooperative cancelSessionTurn + closeSession.
    await client.dispatchSessionTurn({
      operationId: 'op-rpc-cancel',
      orderingScope: 'scope-rpc-1',
      sessionId: 'sess-rh-1',
      fencingEpoch: 1,
      text: 'HOLD_FOR_CANCEL',
    });
    const cancelRes = await client.cancelSessionTurn({
      operationId: 'op-rpc-cancel',
      sessionId: 'sess-rh-1',
      cooperative: true,
      reason: 'user_cancel',
    });
    expect(cancelCalled).toBe(true);
    expect(cancelRes).toEqual({ cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true });
    expect(await client.closeSession({ sessionId: 'sess-rh-1' })).toEqual({ closed: true });
  }, 30_000);

  it('registers all default v3 provider drivers inside spawned out-of-process lattice-runtime-host child with real dataDir', async () => {
    const root = mkTemp('lattice-rh-child-v3-');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(workDir, { recursive: true });

    const sup = new SupervisedRuntimeHostClient({ journalDir, dataDir, backend: 'auto' });
    supervisedClients.push(sup);
    await sup.start();
    expect(sup.connected).toBe(true);
    expect(sup.dataDir).toBe(dataDir);

    // Query capabilities for every single default V3 driver registered inside the spawned child!
    const checks: Array<{
      readonly provider: 'claude' | 'codex' | 'antigravity' | 'grok' | 'opencode' | 'local';
      readonly localBackend?: 'strata' | 'hermes';
      readonly confinement: 'project-restricted' | 'standard-local';
      readonly expectedLifecycle: 'persistent' | 'pooled';
    }> = [
      { provider: 'claude', confinement: 'project-restricted', expectedLifecycle: 'persistent' },
      { provider: 'codex', confinement: 'project-restricted', expectedLifecycle: 'pooled' },
      { provider: 'antigravity', confinement: 'project-restricted', expectedLifecycle: 'persistent' },
      { provider: 'grok', confinement: 'standard-local', expectedLifecycle: 'persistent' },
      { provider: 'opencode', confinement: 'standard-local', expectedLifecycle: 'persistent' },
      { provider: 'local', localBackend: 'strata', confinement: 'project-restricted', expectedLifecycle: 'persistent' },
      { provider: 'local', localBackend: 'hermes', confinement: 'standard-local', expectedLifecycle: 'persistent' },
    ];

    for (const check of checks) {
      const snap = await sup.acquireSession({
        sessionId: `probe-${check.provider}-${check.localBackend ?? 'default'}`,
        provider: check.provider,
        ...(check.localBackend ? { localBackend: check.localBackend } : {}),
        cwd: workDir,
        visibility: 'durable',
        confinement: check.confinement,
        openIfMissing: false,
      });
      expect(snap.open).toBe(false);
      expect(snap.provider).toBe(check.provider);
      expect(snap.lifecycle).toBe(check.expectedLifecycle);
      expect(snap.capabilities.streaming).toBe(true);
      expect(snap.capabilities.confinementModes).toContain(check.confinement);
    }

    await sup.shutdown();
  }, 30_000);
});
