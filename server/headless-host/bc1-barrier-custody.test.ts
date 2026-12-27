import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LatticeDb } from '../db/lattice-db.js';
import {
  HEADLESS_HOST_RECOVERY_TOKEN_HEADER,
  HeadlessExecutionHost,
  HeadlessHostCoordinator,
  HeadlessHostLoopbackServer,
  HeadlessHostRegistry,
  HeadlessHostTransportError,
  isTaskPidAlive,
  LoopbackHttpHostTransport,
  type TaskProcessInspector,
} from './index.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];
const openServers: HeadlessHostLoopbackServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openTempDb(now?: () => Date): LatticeDb {
  const dir = makeTempDir('lattice-bc1-db-');
  const db = LatticeDb.open(dir, now ? { now } : undefined);
  openDbs.push(db);
  return db;
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (err: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function rawLoopbackRequest(
  port: number,
  method: 'GET' | 'POST',
  pathname: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const bodyText = body !== undefined ? JSON.stringify(body) : undefined;
  const reqHeaders: Record<string, string> = {
    host: `127.0.0.1:${port}`,
    accept: 'application/json',
    ...headers,
  };
  if (bodyText !== undefined) {
    reqHeaders['content-type'] = 'application/json; charset=utf-8';
    reqHeaders['content-length'] = String(Buffer.byteLength(bodyText, 'utf8'));
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: pathname, method, headers: reqHeaders },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyText !== undefined) req.write(bodyText, 'utf8');
    req.end();
  });
}

afterEach(async () => {
  while (openServers.length > 0) {
    try { await openServers.pop()!.close(); } catch { /* ignore */ }
  }
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('BC-1: Operation Reservation, Admission Caps (Orion D-2), Barrier Custody & Recovery Proof', () => {
  it('synchronously reserves operationId before spawn so concurrent same-ID submissions get 409 and never double-spawn', async () => {
    const root = makeTempDir('lattice-bc1-dup-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const captureEntered = createDeferred<number>();
    const releaseCapture = createDeferred<void>();
    const inspectedChildPids: number[] = [];

    const inspector: TaskProcessInspector = {
      isPidAlive: isTaskPidAlive,
      readCreationTime: () => '2026-12-09T06:00:00.000Z',
      readIdentityAsync: async (pid) => {
        if (pid !== process.pid) {
          inspectedChildPids.push(pid);
          captureEntered.resolve(pid);
          await releaseCapture.promise;
        }
        return { creationTime: `ct:${pid}`, executable: process.execPath };
      },
      sendSignal: (pid, sig) => {
        process.kill(pid, sig);
      },
    };

    const server = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey, processInspector: inspector });
    openServers.push(server);
    const ready = await server.start();

    const db = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });
    let capturedToken = '';
    const inner = new LoopbackHttpHostTransport();
    const spyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      activatePairing(endpoint: string, req: Parameters<LoopbackHttpHostTransport['activatePairing']>[1]) {
        capturedToken = req.sessionToken;
        return inner.activatePairing(endpoint, req);
      },
    });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport: spyTransport });
    await coordinator.pairLoopbackHost({
      hostId: 'host_dup_barrier',
      label: 'Dup Barrier Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    });

    const payload = {
      operationId: 'op_same_id_race',
      orderingScope: 'worktree:dup',
      hostId: 'host_dup_barrier',
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    };

    // Start first request; wait until it has reserved the slot and entered captureTaskProcessIdentityAsync
    const firstPromise = inner.submitOperation(ready.endpoint, capturedToken, payload);
    const spawnedPid = await captureEntered.promise;
    expect(spawnedPid).toBeGreaterThan(0);

    // Fire concurrent duplicate with the exact same operationId BEFORE first finishes identity capture
    await expect(inner.submitOperation(ready.endpoint, capturedToken, payload)).rejects.toMatchObject({
      code: 'REMOTE_HTTP_ERROR',
      statusCode: 409,
      remoteCode: 'DUPLICATE_OPERATION',
    });

    // Release capture barrier and verify ONLY ONE child was ever spawned
    releaseCapture.resolve();
    const firstResult = await firstPromise;
    expect(firstResult.operationId).toBe('op_same_id_race');
    expect(inspectedChildPids).toHaveLength(1);

    // Cleanly stop spawned child
    const stopRes = await inner.stopOperation(ready.endpoint, capturedToken, 'op_same_id_race', 'cleanup');
    expect(stopRes.stopped).toBe(true);
    expect(isTaskPidAlive(spawnedPid)).toBe(false);
  }, 20_000);

  it('enforces Orion D-2 host-side concurrency, sliding-window rate, session total, and artifact/output caps with truthful 429/413 and zero slot leaks', async () => {
    let nowMs = Date.parse('2026-12-09T06:00:00.000Z');
    const now = () => new Date(nowMs);

    const root = makeTempDir('lattice-bc1-caps-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const server = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      maxConcurrentOperations: 2,
      maxOperationsPerMinute: 3,
      maxTotalOperationsPerSession: 4,
      maxArtifactBytes: 64,
      maxOutputBytes: 32,
      now,
    });
    openServers.push(server);
    const ready = await server.start();

    const db = openTempDb(now);
    const registry = new HeadlessHostRegistry(db, { now });
    const executionHost = new HeadlessExecutionHost({ registry, now });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost });

    await coordinator.pairLoopbackHost({
      hostId: 'host_caps',
      label: 'Caps Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    });

    // Oversized artifact pre-validation fails with 413 WITHOUT consuming concurrency/rate/session slots
    await expect(coordinator.submitOperation({
      operationId: 'op_too_big',
      orderingScope: 'worktree:big',
      hostId: 'host_caps',
      provider: 'claude',
      worktreePath: wt,
      payload: {
        mode: 'standin-artifact',
        artifactRelativePath: 'out/big.txt',
        artifactContent: 'x'.repeat(128),
      },
    })).rejects.toMatchObject({ statusCode: 413, remoteCode: 'ARTIFACT_TOO_LARGE' });

    // Fill maxConcurrentOperations = 2
    await coordinator.submitOperation({
      operationId: 'op_c1',
      orderingScope: 'worktree:c1',
      hostId: 'host_caps',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    await coordinator.submitOperation({
      operationId: 'op_c2',
      orderingScope: 'worktree:c2',
      hostId: 'host_caps',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });

    // 3rd concurrent op MUST return HTTP 429 CAPACITY_EXCEEDED without leaking a slot
    await expect(coordinator.submitOperation({
      operationId: 'op_c3_over_conc',
      orderingScope: 'worktree:c3',
      hostId: 'host_caps',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    })).rejects.toMatchObject({ statusCode: 429, remoteCode: 'CAPACITY_EXCEEDED' });

    // Stop op_c1 -> concurrency drops to 1; 3rd submission in the same minute succeeds
    await coordinator.stopOperation('op_c1', 'free slot');
    await coordinator.submitOperation({
      operationId: 'op_c3_ok',
      orderingScope: 'worktree:c3',
      hostId: 'host_caps',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    await coordinator.stopOperation('op_c3_ok', 'free slot');

    // 4th submission within the same 60-second window MUST hit HTTP 429 RATE_LIMITED
    await expect(coordinator.submitOperation({
      operationId: 'op_rate_limited',
      orderingScope: 'worktree:c4',
      hostId: 'host_caps',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    })).rejects.toMatchObject({ statusCode: 429, remoteCode: 'RATE_LIMITED' });

    // Advance sliding window past 60s -> 4th total session op succeeds
    nowMs += 61_000;
    await coordinator.submitOperation({
      operationId: 'op_c4_ok',
      orderingScope: 'worktree:c4',
      hostId: 'host_caps',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    await coordinator.stopOperation('op_c2', 'free slot');
    await coordinator.stopOperation('op_c4_ok', 'free slot');

    // 5th total session op MUST hit HTTP 429 CAPACITY_EXCEEDED (maxTotalOperationsPerSession = 4)
    nowMs += 61_000;
    await expect(coordinator.submitOperation({
      operationId: 'op_session_cap',
      orderingScope: 'worktree:c5',
      hostId: 'host_caps',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    })).rejects.toMatchObject({ statusCode: 429, remoteCode: 'CAPACITY_EXCEEDED' });
  }, 20_000);

  it('handles Stop racing while captureTaskProcessIdentityAsync is paused at barrier (NEVER 404; terminates verified child)', async () => {
    const root = makeTempDir('lattice-bc1-stop-race-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const captureEntered = createDeferred<number>();
    const releaseCapture = createDeferred<void>();

    const inspector: TaskProcessInspector = {
      isPidAlive: isTaskPidAlive,
      readCreationTime: () => '2026-12-09T06:00:00.000Z',
      readIdentityAsync: async (pid) => {
        if (pid !== process.pid) {
          captureEntered.resolve(pid);
          await releaseCapture.promise;
        }
        return { creationTime: `ct:${pid}`, executable: process.execPath };
      },
      sendSignal: (pid, sig) => {
        process.kill(pid, sig);
      },
    };

    const server = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey, processInspector: inspector });
    openServers.push(server);
    const ready = await server.start();

    const db = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });
    let capturedToken = '';
    const inner = new LoopbackHttpHostTransport();
    const spyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      activatePairing(endpoint: string, req: Parameters<LoopbackHttpHostTransport['activatePairing']>[1]) {
        capturedToken = req.sessionToken;
        return inner.activatePairing(endpoint, req);
      },
    });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport: spyTransport });
    await coordinator.pairLoopbackHost({
      hostId: 'host_stop_race',
      label: 'Stop Race Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    });

    const submitPromise = inner.submitOperation(ready.endpoint, capturedToken, {
      operationId: 'op_stop_while_starting',
      orderingScope: 'worktree:sr',
      hostId: 'host_stop_race',
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });

    const childPid = await captureEntered.promise;

    // Query while starting -> truthful 'starting', NOT not_received
    const qMid = await inner.queryOperation(ready.endpoint, capturedToken, 'op_stop_while_starting', 0);
    expect(qMid.status).toBe('starting');

    // Issue Stop WHILE identity capture is still blocked -> MUST NOT 404!
    const stopPromise = inner.stopOperation(ready.endpoint, capturedToken, 'op_stop_while_starting', 'Owner stopped mid-start');
    // Allow loopback HTTP POST /stop to arrive at the server and park on op.identityCapturePromise before releasing barrier.
    await new Promise((r) => setTimeout(r, 60));

    // Release barrier so identity completes and Stop terminates the verified child
    releaseCapture.resolve();

    const [submitRes, stopRes] = await Promise.all([submitPromise, stopPromise]);
    expect(stopRes.operationId).toBe('op_stop_while_starting');
    expect(stopRes.status).toBe('stopped');
    expect(stopRes.stopped).toBe(true);
    expect(stopRes.verified).toBe(true);
    expect(stopRes.reason).toBe('killed_verified');
    expect(submitRes.state).toBe('stopped');
    expect(isTaskPidAlive(childPid)).toBe(false);
  }, 20_000);

  it('retains custody and awaits verified termination when revoke, epoch rotation, or token expiry races with identity capture', async () => {
    let nowMs = Date.parse('2026-12-09T06:00:00.000Z');
    const now = () => new Date(nowMs);

    const root = makeTempDir('lattice-bc1-postspawn-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });

    const runPostSpawnCase = async (scenario: 'rotate' | 'expire' | 'revoke') => {
      const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;
      const captureEntered = createDeferred<number>();
      const releaseCapture = createDeferred<void>();

      const inspector: TaskProcessInspector = {
        isPidAlive: isTaskPidAlive,
        readCreationTime: () => '2026-12-09T06:00:00.000Z',
        readIdentityAsync: async (pid) => {
          if (pid !== process.pid) {
            captureEntered.resolve(pid);
            await releaseCapture.promise;
          }
          return { creationTime: `ct:${pid}`, executable: process.execPath };
        },
        sendSignal: (pid, sig) => {
          process.kill(pid, sig);
        },
      };

      const server = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey, processInspector: inspector, now });
      openServers.push(server);
      const ready = await server.start();

      const db = openTempDb(now);
      const registry = new HeadlessHostRegistry(db, { now });
      const executionHost = new HeadlessExecutionHost({ registry, now });
      let sessionToken = '';
      let recoveryToken = '';
      const inner = new LoopbackHttpHostTransport();
      const spyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
        activatePairing(endpoint: string, req: Parameters<LoopbackHttpHostTransport['activatePairing']>[1]) {
          sessionToken = req.sessionToken;
          recoveryToken = req.recoveryToken ?? '';
          return inner.activatePairing(endpoint, req);
        },
      });
      const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport: spyTransport });
      const hostId = `host_ps_${scenario}`;
      await coordinator.pairLoopbackHost({
        hostId,
        label: `PostSpawn ${scenario}`,
        endpoint: ready.endpoint,
        pairingKey,
        allowedRoots: [root],
        tokenTtlSeconds: 60,
      });

      const opId = `op_ps_${scenario}`;
      const submitCaughtPromise = inner.submitOperation(ready.endpoint, sessionToken, {
        operationId: opId,
        orderingScope: `worktree:${scenario}`,
        hostId,
        fencingEpoch: 1,
        provider: 'claude',
        worktreePath: wt,
        payload: { mode: 'standin-sleep', durationMs: 30_000 },
      }).then(
        () => undefined,
        (err: unknown) => err,
      );

      const childPid = await captureEntered.promise;

      let revokePromise: Promise<unknown> | undefined;
      if (scenario === 'rotate') {
        await coordinator.bumpFencingEpoch(hostId);
      } else if (scenario === 'expire') {
        nowMs += 61_000;
      } else {
        revokePromise = coordinator.revokeHost(hostId, 'Revoked while starting');
        // Deterministically wait until POST /v1/revoke has arrived, fenced admission (`revoked: true`),
        // and parked on `op.identityCapturePromise` before releasing the barrier.
        for (let i = 0; i < 50; i++) {
          const h = await inner.health(ready.endpoint);
          if (h.revoked) break;
          await new Promise((r) => setTimeout(r, 15));
        }
      }

      releaseCapture.resolve();
      if (revokePromise) await revokePromise;

      const caught = await submitCaughtPromise;
      expect(caught).toBeInstanceOf(HeadlessHostTransportError);
      const tErr = caught as HeadlessHostTransportError;
      if (scenario === 'rotate') {
        expect(tErr.statusCode).toBe(403); // Old token invalidated by rotation
      } else if (scenario === 'expire') {
        expect(tErr.statusCode).toBe(403);
        expect(tErr.remoteCode).toBe('TOKEN_EXPIRED');
      } else {
        expect(tErr.statusCode).toBe(403);
        expect(tErr.remoteCode).toBe('HOST_REVOKED');
      }
      expect(tErr.remoteBody?.terminationStatus).toBe('confirmed_stopped');
      expect(tErr.remoteBody?.verified).toBe(true);
      expect(isTaskPidAlive(childPid)).toBe(false);

      // Custody record MUST still be retained and queryable via narrowly scoped recovery proof!
      const recStatus = await inner.queryOperationWithRecovery(ready.endpoint, recoveryToken, opId, 0);
      expect(recStatus.status).toBe('stopped');
      expect(recStatus.processIdentity?.pid).toBe(childPid);
    };

    await runPostSpawnCase('rotate');
    await runPostSpawnCase('expire');
    await runPostSpawnCase('revoke');
  }, 30_000);

  it('marks termination_uncertain without killing unverifiable PID on Stop/Revoke, and allows narrowly scoped recovery proof after expiry/revoke without restoring execute authority', async () => {
    let nowMs = Date.parse('2026-12-09T06:30:00.000Z');
    const now = () => new Date(nowMs);

    const root = makeTempDir('lattice-bc1-uncertain-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    let allowInspect = false;
    const signaledPids: number[] = [];
    const childCreationByPid = new Map<number, string>();

    const inspector: TaskProcessInspector = {
      isPidAlive: isTaskPidAlive,
      readCreationTime: (pid) => (allowInspect ? childCreationByPid.get(pid) : undefined),
      readIdentityAsync: async (pid) => {
        if (pid === process.pid) {
          return { creationTime: 'host-ct', executable: process.execPath };
        }
        if (!childCreationByPid.has(pid)) {
          childCreationByPid.set(pid, `ct:${pid}`);
        }
        if (!allowInspect) {
          // Simulate inspection failure -> PID is unverifiable!
          return undefined;
        }
        return { creationTime: childCreationByPid.get(pid)!, executable: process.execPath };
      },
      sendSignal: (pid, sig) => {
        signaledPids.push(pid);
        process.kill(pid, sig);
      },
    };

    const server = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      processInspector: inspector,
      now,
    });
    openServers.push(server);
    const ready = await server.start();

    const db = openTempDb(now);
    const registry = new HeadlessHostRegistry(db, { now });
    const executionHost = new HeadlessExecutionHost({ registry, now });
    let capturedRecoveryToken = '';
    const inner = new LoopbackHttpHostTransport();
    const spyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      activatePairing(endpoint: string, req: Parameters<LoopbackHttpHostTransport['activatePairing']>[1]) {
        capturedRecoveryToken = req.recoveryToken ?? '';
        return inner.activatePairing(endpoint, req);
      },
    });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport: spyTransport });

    await coordinator.pairLoopbackHost({
      hostId: 'host_unverif',
      label: 'Unverifiable Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
      tokenTtlSeconds: 60,
    });

    // Submit while inspection succeeds initially, then break inspection before Stop & Revoke!
    allowInspect = true;
    const op = await coordinator.submitOperation({
      operationId: 'op_unverif_1',
      orderingScope: 'worktree:unverif',
      hostId: 'host_unverif',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    const childPid = op.processIdentity!.pid;
    expect(isTaskPidAlive(childPid)).toBe(true);

    // Break inspection -> PID is now unverifiable
    allowInspect = false;

    // 1. Stop MUST refuse to signal unverifiable PID and mark termination_uncertain (preserving exact processIdentity!)
    const stopAttempt = await coordinator.stopOperation('op_unverif_1', 'Try stop while unverifiable');
    expect(stopAttempt.stopped).toBe(false);
    expect(stopAttempt.verified).toBe(false);
    expect(stopAttempt.status).toBe('termination_uncertain');
    expect(stopAttempt.reason).toBe('unverifiable_identity');
    expect(signaledPids).toEqual([]);
    expect(executionHost.getOperation('op_unverif_1')?.state).toBe('termination_uncertain');
    expect(executionHost.getOperation('op_unverif_1')?.processIdentity?.pid).toBe(childPid);

    // 2. Revoke MUST NOT blindly mark op_unverif_1 'stopped' just because HTTP 200 returned!
    const revokeRes = await coordinator.revokeHost('host_unverif', 'Revoke while unverifiable');
    expect(revokeRes.remoteNotified).toBe(true);
    expect(revokeRes.credentialsRevoked).toBe(true);
    expect(revokeRes.allTerminated).toBe(false);
    expect(revokeRes.operations).toEqual([
      expect.objectContaining({
        operationId: 'op_unverif_1',
        terminationStatus: 'termination_uncertain',
        verified: false,
      }),
    ]);
    expect(signaledPids).toEqual([]);
    expect(executionHost.getOperation('op_unverif_1')?.state).toBe('termination_uncertain');
    expect(executionHost.getOperation('op_unverif_1')?.processIdentity?.pid).toBe(childPid);

    // Advance live clock past execution token TTL as well (both expired AND revoked!)
    nowMs += 61_000;

    // 3. Recovery token MUST NEVER restore execution authority (POST /v1/operations refused 403 RECOVERY_SCOPE_DENIED)!
    const submitWithRecoveryHeader = await rawLoopbackRequest(
      ready.port,
      'POST',
      '/v1/operations',
      { [HEADLESS_HOST_RECOVERY_TOKEN_HEADER]: capturedRecoveryToken },
      { operationId: 'op_abuse', orderingScope: 'worktree:abuse', hostId: 'host_unverif', fencingEpoch: 1, provider: 'claude', worktreePath: wt },
    );
    expect(submitWithRecoveryHeader.status).toBe(403);
    expect(submitWithRecoveryHeader.json.code).toBe('RECOVERY_SCOPE_DENIED');

    const submitWithRecoveryAsBearer = await rawLoopbackRequest(
      ready.port,
      'POST',
      '/v1/operations',
      { authorization: `Bearer ${capturedRecoveryToken}` },
      { operationId: 'op_abuse2', orderingScope: 'worktree:abuse', hostId: 'host_unverif', fencingEpoch: 1, provider: 'claude', worktreePath: wt },
    );
    expect(submitWithRecoveryAsBearer.status).toBe(403);
    expect(submitWithRecoveryAsBearer.json.code).toBe('RECOVERY_SCOPE_DENIED');

    // 4. Once OS inspection recovers, narrowly scoped verified recovery status & Stop SUCCEED even after revocation!
    allowInspect = true;
    const recStatus = await coordinator.recoverOperationStatus('op_unverif_1');
    expect(recStatus.state).toBe('termination_uncertain');

    const recStop = await coordinator.recoverStopOperation('op_unverif_1', 'Recovery stop after inspection restored');
    expect(recStop.stopped).toBe(true);
    expect(recStop.verified).toBe(true);
    expect(recStop.status).toBe('stopped');
    expect(recStop.operation.state).toBe('stopped');
    expect(signaledPids).toContain(childPid);
    expect(isTaskPidAlive(childPid)).toBe(false);
  }, 20_000);

  it('fences admission immediately during close() while terminating starting/active operations truthfully', async () => {
    const root = makeTempDir('lattice-bc1-close-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const captureEntered = createDeferred<number>();
    const releaseCapture = createDeferred<void>();

    const inspector: TaskProcessInspector = {
      isPidAlive: isTaskPidAlive,
      readCreationTime: () => '2026-12-09T06:00:00.000Z',
      readIdentityAsync: async (pid) => {
        if (pid !== process.pid) {
          captureEntered.resolve(pid);
          await releaseCapture.promise;
        }
        return { creationTime: `ct:${pid}`, executable: process.execPath };
      },
      sendSignal: (pid, sig) => {
        process.kill(pid, sig);
      },
    };

    const server = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey, processInspector: inspector });
    openServers.push(server);
    const ready = await server.start();

    const db = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });
    let token = '';
    const inner = new LoopbackHttpHostTransport();
    const spyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      activatePairing(endpoint: string, req: Parameters<LoopbackHttpHostTransport['activatePairing']>[1]) {
        token = req.sessionToken;
        return inner.activatePairing(endpoint, req);
      },
    });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport: spyTransport });
    await coordinator.pairLoopbackHost({
      hostId: 'host_close_race',
      label: 'Close Race Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    });

    const op1Promise = inner.submitOperation(ready.endpoint, token, {
      operationId: 'op_close_1',
      orderingScope: 'worktree:close1',
      hostId: 'host_close_race',
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    }).catch(() => undefined);

    const childPid = await captureEntered.promise;

    // Begin close() while op_close_1 is still paused in 'starting'
    const closePromise = server.close();

    // New admission during close() MUST be immediately refused with 503 HOST_CLOSING!
    await expect(inner.submitOperation(ready.endpoint, token, {
      operationId: 'op_close_2_rejected',
      orderingScope: 'worktree:close2',
      hostId: 'host_close_race',
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    })).rejects.toMatchObject({ statusCode: 503, remoteCode: 'HOST_CLOSING' });

    // Release capture barrier -> close() terminates op_close_1 cleanly and reports per-op evidence
    releaseCapture.resolve();
    const [closeRes] = await Promise.all([
      closePromise,
      op1Promise.catch(() => undefined),
    ]);
    expect(closeRes.closed).toBe(true);
    expect(closeRes.allTerminated).toBe(true);
    expect(closeRes.operations).toEqual([
      expect.objectContaining({
        operationId: 'op_close_1',
        terminationStatus: 'confirmed_stopped',
        verified: true,
      }),
    ]);
    expect(isTaskPidAlive(childPid)).toBe(false);
  }, 20_000);
});
