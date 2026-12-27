import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { LatticeDb } from '../db/lattice-db.js';
import { MemoryProtector, type SecretProtector } from '../lib/dpapi.js';
import { sameKey } from '../lib/page-key.js';
import { SecretStore } from '../lib/secret-store.js';
import { DEFAULT_NATIVE_HOST_FLAGS } from '../native-hosts/flags.js';
import {
  HEADLESS_HOST_RECOVERY_VAULT_ENTROPY,
  HEADLESS_HOST_RECOVERY_VAULT_FILE,
  HeadlessExecutionHost,
  HeadlessHostCoordinator,
  HeadlessHostLoopbackServer,
  HeadlessHostRegistry,
  isTaskPidAlive,
  LoopbackHttpHostTransport,
  registerHeadlessHostRoutes,
  type HeadlessHostTransportClient,
  type TaskProcessInspector,
} from './index.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];
const openServers: HeadlessHostLoopbackServer[] = [];
const openNetServers: Array<net.Server | http.Server> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFastInspector(signaledPids?: number[]): TaskProcessInspector {
  return {
    isPidAlive: isTaskPidAlive,
    readCreationTime: (pid) => (isTaskPidAlive(pid) ? `ct:${pid}` : undefined),
    readExecutable: (pid) => (isTaskPidAlive(pid) ? process.execPath : undefined),
    readIdentity: (pid) => (isTaskPidAlive(pid) ? { creationTime: `ct:${pid}`, executable: process.execPath } : undefined),
    readIdentityAsync: async (pid) => (isTaskPidAlive(pid) ? { creationTime: `ct:${pid}`, executable: process.execPath } : undefined),
    readCreationTimeAsync: async (pid) => (isTaskPidAlive(pid) ? `ct:${pid}` : undefined),
    sendSignal: (pid, signal) => {
      signaledPids?.push(pid);
      try {
        process.kill(pid, signal);
      } catch {
        // Already exited.
      }
    },
  };
}

interface MountedAppHarness {
  readonly app: Hono;
  readonly db: LatticeDb;
  readonly registry: HeadlessHostRegistry;
  readonly executionHost: HeadlessExecutionHost;
  readonly coordinator: HeadlessHostCoordinator;
  readonly secretStore: SecretStore;
  readonly reqJson: (
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<{ status: number; json: Record<string, unknown> }>;
}

function mountHeadlessHostApp(options: {
  readonly dataDir: string;
  readonly protector: SecretProtector;
  readonly transport?: HeadlessHostTransportClient;
  readonly now?: () => Date;
}): MountedAppHarness {
  const db = LatticeDb.open(options.dataDir, options.now ? { now: options.now } : undefined);
  openDbs.push(db);
  const registry = new HeadlessHostRegistry(db, options.now ? { now: options.now } : {});
  const executionHost = new HeadlessExecutionHost({
    registry,
    ...(options.now ? { now: options.now } : {}),
  });
  const secretStore = new SecretStore(options.dataDir, {
    file: HEADLESS_HOST_RECOVERY_VAULT_FILE,
    entropy: HEADLESS_HOST_RECOVERY_VAULT_ENTROPY,
    protector: options.protector,
    label: 'Headless host recovery vault',
  });
  const coordinator = new HeadlessHostCoordinator({
    registry,
    executionHost,
    dataDir: options.dataDir,
    recoverySecretStore: secretStore,
    ...(options.transport ? { transport: options.transport } : {}),
  });

  const app = new Hono();
  const api = new Hono();
  registerHeadlessHostRoutes(api, {
    getNativeHosts: () => ({
      flags: { ...DEFAULT_NATIVE_HOST_FLAGS, headlessHost: true },
      headlessHostCoordinator: coordinator,
    }),
    requireApproval: (c) => {
      if (!sameKey(c.req.header('x-agentic-os-approval'), 'owner-approved')) {
        throw Object.assign(new Error('Missing owner approval token'), { code: 'FORBIDDEN' });
      }
    },
  });
  app.route('/api', api);

  const reqJson = async (
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: Record<string, unknown> }> => {
    const reqHeaders: Record<string, string> = {
      accept: 'application/json',
      ...headers,
    };
    if (method === 'POST' && !('x-agentic-os-approval' in reqHeaders)) {
      reqHeaders['x-agentic-os-approval'] = 'owner-approved';
    }
    let bodyStr: string | undefined;
    if (body !== undefined) {
      reqHeaders['content-type'] = 'application/json; charset=utf-8';
      bodyStr = JSON.stringify(body);
    }
    const res = await app.request(`http://127.0.0.1:4871${pathname}`, {
      method,
      headers: reqHeaders,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    });
    const text = await res.text();
    return {
      status: res.status,
      json: text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {},
    };
  };

  return { app, db, registry, executionHost, coordinator, secretStore, reqJson };
}

afterEach(async () => {
  while (openNetServers.length > 0) {
    const srv = openNetServers.pop()!;
    await new Promise<void>((resolve) => {
      try { srv.close(() => resolve()); } catch { resolve(); }
    });
  }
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

describe('C2R-1: Mounted Hono Routes + OS-Protected SecretStore Recovery, Crash Custody & Identity Monotonicity', () => {
  it('a) survives coordinator restart with ZERO attachSession injection: SecretStore enables GET ?sync=1, POST /stop, and POST /reconnect (recovery_only) while POST /operations fails closed', async () => {
    const dataDir = makeTempDir('lattice-c2r1-data-a-');
    const root = makeTempDir('lattice-c2r1-root-a-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const protector = new MemoryProtector();

    const server = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      processInspector: makeFastInspector(),
    });
    openServers.push(server);
    const ready = await server.start();

    let capturedSessionToken = '';
    let capturedRecoveryToken = '';
    const inner = new LoopbackHttpHostTransport();
    const spyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      activatePairing(endpoint: string, req: Parameters<LoopbackHttpHostTransport['activatePairing']>[1]) {
        capturedSessionToken = req.sessionToken;
        capturedRecoveryToken = req.recoveryToken ?? '';
        return inner.activatePairing(endpoint, req);
      },
    });

    // Boot 1: pair and submit two long-running ops through mounted Hono routes
    const boot1 = mountHeadlessHostApp({ dataDir, protector, transport: spyTransport });
    const pairRes = await boot1.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_restart_vault',
      label: 'Vault Restart Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    });
    expect(pairRes.status).toBe(201);
    expect(capturedSessionToken).toMatch(/^lht_/);
    expect(capturedRecoveryToken).toMatch(/^lhr_/);

    // Verify encrypted SecretStore vault on disk: ZERO plaintext recoveryToken, ZERO sessionToken, ZERO pairingKey!
    const vaultPath = path.join(dataDir, HEADLESS_HOST_RECOVERY_VAULT_FILE);
    expect(fs.existsSync(vaultPath)).toBe(true);
    const rawVaultFile = fs.readFileSync(vaultPath, 'utf8');
    expect(rawVaultFile).not.toContain(capturedRecoveryToken);
    expect(rawVaultFile).not.toContain(capturedSessionToken);
    expect(rawVaultFile).not.toContain(pairingKey);
    const decryptedVault = JSON.parse((await boot1.secretStore.get())!) as Record<string, Record<string, unknown>>;
    expect(decryptedVault.host_restart_vault).toMatchObject({
      endpoint: ready.endpoint,
      recoveryToken: capturedRecoveryToken,
      bootId: ready.bootId,
      hostInstanceId: ready.hostInstanceId,
    });
    expect(JSON.stringify(decryptedVault)).not.toContain(capturedSessionToken);
    expect(JSON.stringify(decryptedVault)).not.toContain(pairingKey);

    // Verify ZERO plaintext tokens in SQLite!
    const sqlDump = ['outbox', 'outbox_results', 'execution_events', 'host_pairings', 'host_session_tokens', 'execution_hosts']
      .map((t) => JSON.stringify(boot1.db.rawDb.prepare(`SELECT * FROM ${t}`).all()))
      .join('\n');
    expect(sqlDump).not.toContain(capturedSessionToken);
    expect(sqlDump).not.toContain(capturedRecoveryToken);
    expect(sqlDump).not.toContain(pairingKey);

    const submit1 = await boot1.reqJson('POST', '/api/headless-hosts/host_restart_vault/operations', {
      operationId: 'op_restart_sync',
      orderingScope: 'worktree:sync',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000, progressMessage: 'alive-across-restart' },
    });
    expect(submit1.status).toBe(201);
    const submit2 = await boot1.reqJson('POST', '/api/headless-hosts/host_restart_vault/operations', {
      operationId: 'op_restart_stop',
      orderingScope: 'worktree:stop',
      provider: 'codex',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    expect(submit2.status).toBe(201);
    const stopChildPid = (submit2.json.operation as { processIdentity?: { pid: number } }).processIdentity!.pid;
    expect(isTaskPidAlive(stopChildPid)).toBe(true);

    // Shut down coordinator 1 and close DB 1 (SecretStore MUST NOT be wiped!)
    await boot1.coordinator.shutdown({ timeoutMs: 500 });
    boot1.db.close();
    openDbs.pop();
    expect(fs.existsSync(vaultPath)).toBe(true);

    // Boot 2: fresh coordinator & mounted Hono routes with ZERO attachSession() calls!
    const boot2 = mountHeadlessHostApp({ dataDir, protector });

    // Confirm rehydrated ops start conservatively as uncertain_unreachable
    expect(boot2.executionHost.getOperation('op_restart_sync')?.state).toBe('uncertain_unreachable');
    expect(boot2.executionHost.getOperation('op_restart_stop')?.state).toBe('uncertain_unreachable');

    // 1. POST /operations MUST fail closed (no active execution session!)
    const submitAfterRestart = await boot2.reqJson('POST', '/api/headless-hosts/host_restart_vault/operations', {
      operationId: 'op_must_fail_closed',
      orderingScope: 'worktree:denied',
      provider: 'claude',
      worktreePath: wt,
    });
    expect(submitAfterRestart.status).toBe(403);
    expect(submitAfterRestart.json.code).toBe('HOST_NOT_PAIRED');

    // 2. GET /operations/:id?sync=1 MUST succeed via SecretStore persisted endpoint (NO endpoint override needed!)
    const syncRes = await boot2.reqJson(
      'GET',
      '/api/headless-hosts/operations/op_restart_sync?sync=1',
    );
    expect(syncRes.status).toBe(200);
    expect((syncRes.json.operation as { state: string }).state).toBe('running');

    // Non-loopback endpoint on reconnect MUST fail closed with 403 NON_LOOPBACK_FORBIDDEN
    const badEndpointRes = await boot2.reqJson(
      'POST',
      '/api/headless-hosts/host_restart_vault/reconnect',
      { endpoint: 'http://192.168.1.50:4871' },
    );
    expect(badEndpointRes.status).toBe(403);
    expect(badEndpointRes.json.code).toBe('NON_LOOPBACK_FORBIDDEN');

    // 3. POST /operations/:id/stop MUST succeed via SecretStore persisted endpoint and kill the verified child PID!
    const stopRes = await boot2.reqJson('POST', '/api/headless-hosts/operations/op_restart_stop/stop', {
      reason: 'Owner stopped after coordinator restart',
    });
    expect(stopRes.status).toBe(200);
    expect(stopRes.json.stopped).toBe(true);
    expect(stopRes.json.verified).toBe(true);
    expect(stopRes.json.status).toBe('stopped');
    expect(isTaskPidAlive(stopChildPid)).toBe(false);

    // 4. POST /hosts/:id/reconnect MUST run in recovery_only mode (executionRestored: false, hostOnline: false)
    //    and MUST NOT restore execution authority!
    const reconRes = await boot2.reqJson('POST', '/api/headless-hosts/host_restart_vault/reconnect', {
      endpoint: ready.endpoint,
    });
    expect(reconRes.status).toBe(200);
    expect(reconRes.json.mode).toBe('recovery_only');
    expect(reconRes.json.executionRestored).toBe(false);
    expect(reconRes.json.hostOnline).toBe(false);

    // Execution submission STILL fails closed after recovery_only reconnect!
    const submitStillDenied = await boot2.reqJson('POST', '/api/headless-hosts/host_restart_vault/operations', {
      operationId: 'op_still_denied',
      orderingScope: 'worktree:denied2',
      provider: 'claude',
      worktreePath: wt,
    });
    expect(submitStillDenied.status).toBe(403);
    expect(submitStillDenied.json.code).toBe('HOST_NOT_PAIRED');

    // Cleanly stop remaining child via recovery Stop
    const cleanupStop = await boot2.reqJson('POST', '/api/headless-hosts/operations/op_restart_sync/stop', {
      reason: 'Cleanup',
    });
    expect(cleanupStop.status).toBe(200);
    expect(cleanupStop.json.stopped).toBe(true);
  }, 25_000);

  it('b) allows mounted POST /operations/:id/stop & GET ?sync=1 after BOTH token expiry and host revocation via SecretStore while POST /operations and revoked reconnect re-attach fail closed', async () => {
    let nowMs = Date.parse('2026-12-09T10:00:00.000Z');
    const now = () => new Date(nowMs);
    const dataDir = makeTempDir('lattice-c2r1-data-b-');
    const root = makeTempDir('lattice-c2r1-root-b-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const protector = new MemoryProtector();

    let allowInspect = true;
    const baseInspector = makeFastInspector();
    const controllableInspector: TaskProcessInspector = {
      isPidAlive: baseInspector.isPidAlive,
      readCreationTime: (pid) => (allowInspect ? baseInspector.readCreationTime(pid) : undefined),
      readIdentityAsync: async (pid) => {
        if (pid === process.pid) return { creationTime: 'host-ct', executable: process.execPath };
        return allowInspect ? await baseInspector.readIdentityAsync!(pid) : undefined;
      },
      sendSignal: baseInspector.sendSignal,
    };

    const server = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      processInspector: controllableInspector,
      now,
    });
    openServers.push(server);
    const ready = await server.start();

    const appHarness = mountHeadlessHostApp({ dataDir, protector, now });
    const pairRes = await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_exp_rev',
      label: 'Expiry & Revoke Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
      tokenTtlSeconds: 60,
    });
    expect(pairRes.status).toBe(201);

    // Submit two operations
    const opExp = await appHarness.reqJson('POST', '/api/headless-hosts/host_exp_rev/operations', {
      operationId: 'op_after_exp_stop',
      orderingScope: 'worktree:exp1',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    expect(opExp.status).toBe(201);
    const opRev = await appHarness.reqJson('POST', '/api/headless-hosts/host_exp_rev/operations', {
      operationId: 'op_after_rev_stop',
      orderingScope: 'worktree:rev1',
      provider: 'codex',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    expect(opRev.status).toBe(201);
    const pidExp = (opExp.json.operation as { processIdentity?: { pid: number } }).processIdentity!.pid;
    const pidRev = (opRev.json.operation as { processIdentity?: { pid: number } }).processIdentity!.pid;

    // 1. Expire session token!
    nowMs += 65_000;

    // POST /operations MUST fail closed with 403 TOKEN_EXPIRED
    const submitExpired = await appHarness.reqJson('POST', '/api/headless-hosts/host_exp_rev/operations', {
      operationId: 'op_exp_denied',
      orderingScope: 'worktree:exp2',
      provider: 'claude',
      worktreePath: wt,
    });
    expect(submitExpired.status).toBe(403);
    expect(submitExpired.json.code).toBe('TOKEN_EXPIRED');

    // Mounted POST /operations/:id/stop MUST succeed via recovery proof!
    const stopExpired = await appHarness.reqJson('POST', '/api/headless-hosts/operations/op_after_exp_stop/stop', {
      reason: 'Stopped after token expiry',
    });
    expect(stopExpired.status).toBe(200);
    expect(stopExpired.json.stopped).toBe(true);
    expect(stopExpired.json.verified).toBe(true);
    expect(isTaskPidAlive(pidExp)).toBe(false);

    // 2. Break inspection temporarily so revoke leaves op_after_rev_stop in termination_uncertain, then revoke host!
    allowInspect = false;
    const revokeRes = await appHarness.reqJson('POST', '/api/headless-hosts/host_exp_rev/revoke', {
      reason: 'Owner revoked compromised host',
    });
    expect(revokeRes.status).toBe(200);
    expect(appHarness.executionHost.getOperation('op_after_rev_stop')?.state).toBe('uncertain_unreachable');

    // POST /operations MUST fail closed with 403 HOST_REVOKED
    const submitRevoked = await appHarness.reqJson('POST', '/api/headless-hosts/host_exp_rev/operations', {
      operationId: 'op_rev_denied',
      orderingScope: 'worktree:rev2',
      provider: 'claude',
      worktreePath: wt,
    });
    expect(submitRevoked.status).toBe(403);
    expect(submitRevoked.json.code).toBe('HOST_REVOKED');

    // POST /hosts/:id/reconnect MUST refuse revoked host even with explicit pairingKey!
    const reconRevoked = await appHarness.reqJson('POST', '/api/headless-hosts/host_exp_rev/reconnect', {
      pairingKey: 'lhp_attempt_reattach_revoked',
      endpoint: ready.endpoint,
    });
    expect(reconRevoked.status).toBe(403);
    expect(reconRevoked.json.code).toBe('HOST_REVOKED');

    // Restore inspection -> mounted GET ?sync=1 and POST /operations/:id/stop STILL succeed via SecretStore recovery after revocation!
    allowInspect = true;
    const syncAfterRevoke = await appHarness.reqJson('GET', '/api/headless-hosts/operations/op_after_rev_stop?sync=1');
    expect(syncAfterRevoke.status).toBe(200);

    const stopAfterRevoke = await appHarness.reqJson('POST', '/api/headless-hosts/operations/op_after_rev_stop/stop', {
      reason: 'Owner recovery stop after host revocation',
    });
    expect(stopAfterRevoke.status).toBe(200);
    expect(stopAfterRevoke.json.stopped).toBe(true);
    expect(stopAfterRevoke.json.verified).toBe(true);
    expect((stopAfterRevoke.json.operation as { state: string }).state).toBe('stopped');
    expect(isTaskPidAlive(pidRev)).toBe(false);
  }, 25_000);

  it('c) NEVER falsely certifies a lost/unverified child on host crash before process identity capture; verifies rehydrated PIDs truthfully', async () => {
    const dataDir = makeTempDir('lattice-c2r1-data-c-');
    const stateDir = makeTempDir('lattice-c2r1-state-c-');
    const root = makeTempDir('lattice-c2r1-root-c-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey1 = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const protector = new MemoryProtector();

    const server1 = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey: pairingKey1,
      stateDir,
      processInspector: makeFastInspector(),
    });
    openServers.push(server1);
    const ready1 = await server1.start();

    const appHarness = mountHeadlessHostApp({ dataDir, protector });
    const pairRes = await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_crash_id',
      label: 'Crash Custody Host',
      endpoint: ready1.endpoint,
      pairingKey: pairingKey1,
      allowedRoots: [root],
    });
    expect(pairRes.status).toBe(201);

    // Submit a real op on server1 so coordinator & ledger track this host
    const op1Res = await appHarness.reqJson('POST', '/api/headless-hosts/host_crash_id/operations', {
      operationId: 'op_crash_no_pid',
      orderingScope: 'worktree:crash1',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 20_000 },
    });
    expect(op1Res.status).toBe(201);
    const op2Res = await appHarness.reqJson('POST', '/api/headless-hosts/host_crash_id/operations', {
      operationId: 'op_crash_exited_pid',
      orderingScope: 'worktree:crash2',
      provider: 'codex',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 20_000 },
    });
    expect(op2Res.status).toBe(201);
    const op2Pid = (op2Res.json.operation as { processIdentity?: { pid: number } }).processIdentity!.pid;

    // Close server1 cleanly, then simulate a host crash right after write-ahead reservation/spawn BEFORE process identity capture:
    // - op_crash_no_pid: state='starting', processIdentity omitted!
    // - op_crash_exited_pid: state='running', verified processIdentity of an already-exited child!
    await server1.close();
    openServers.pop();
    expect(isTaskPidAlive(op2Pid)).toBe(false);

    const ledgerPath = path.join(stateDir, 'receipt-ledger.json');
    const diskLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as {
      operations: Record<string, Record<string, unknown>>;
    };
    diskLedger.operations.op_crash_no_pid = {
      ...diskLedger.operations.op_crash_no_pid,
      state: 'starting',
    };
    delete diskLedger.operations.op_crash_no_pid.processIdentity;
    diskLedger.operations.op_crash_exited_pid = {
      ...diskLedger.operations.op_crash_exited_pid,
      state: 'running',
      processIdentity: { pid: op2Pid, creationTime: `ct:${op2Pid}`, executable: process.execPath, verified: true },
    };
    fs.writeFileSync(ledgerPath, JSON.stringify(diskLedger, null, 2), 'utf8');

    // Restart server2 against the SAME stateDir with a fresh one-time pairingKey
    const signaledOnServer2: number[] = [];
    const pairingKey2 = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const server2 = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey: pairingKey2,
      stateDir,
      processInspector: makeFastInspector(signaledOnServer2),
    });
    openServers.push(server2);
    const ready2 = await server2.start();
    expect(ready2.hostInstanceId).toBe(ready1.hostInstanceId);
    expect(ready2.bootId).not.toBe(ready1.bootId);

    // Owner explicitly re-attaches fresh execution session with bumped epoch via mounted POST /hosts/:id/reconnect
    const reattachRes = await appHarness.reqJson('POST', '/api/headless-hosts/host_crash_id/reconnect', {
      pairingKey: pairingKey2,
      endpoint: ready2.endpoint,
    });
    expect(reattachRes.status).toBe(200);
    expect(reattachRes.json.mode).toBe('session_reattached');
    expect(reattachRes.json.executionRestored).toBe(true);
    expect(reattachRes.json.fencingEpoch).toBe(2);

    // 1. Mounted POST /operations/op_crash_no_pid/stop MUST return termination_uncertain (NEVER falsely 'stopped'!)
    //    and MUST NOT signal any PID!
    const stopNoPid = await appHarness.reqJson('POST', '/api/headless-hosts/operations/op_crash_no_pid/stop', {
      reason: 'Stop after crash before processIdentity capture',
    });
    expect(stopNoPid.status).toBe(200);
    expect(stopNoPid.json.status).toBe('termination_uncertain');
    expect(stopNoPid.json.stopped).toBe(false);
    expect(stopNoPid.json.verified).toBe(false);
    expect(stopNoPid.json.identityVerified).toBe(false);
    expect(stopNoPid.json.reason).toBe('missing_process_identity_after_restart');
    expect((stopNoPid.json.operation as { state: string }).state).toBe('termination_uncertain');
    expect(signaledOnServer2).toEqual([]);

    // 2. Mounted POST /operations/op_crash_exited_pid/stop verifies via OS inspection that exact PID+creationTime
    //    is no longer running -> truthfully marks 'stopped' (verified: true) without signaling!
    const stopExitedPid = await appHarness.reqJson('POST', '/api/headless-hosts/operations/op_crash_exited_pid/stop', {
      reason: 'Verify exited child after restart',
    });
    expect(stopExitedPid.status).toBe(200);
    expect(stopExitedPid.json.status).toBe('stopped');
    expect(stopExitedPid.json.stopped).toBe(true);
    expect(stopExitedPid.json.verified).toBe(true);
    expect(stopExitedPid.json.identityVerified).toBe(true);
    expect(stopExitedPid.json.reason).toBe('already_exited');
    expect((stopExitedPid.json.operation as { state: string }).state).toBe('stopped');
    expect(signaledOnServer2).toEqual([]);
  }, 25_000);

  it('d) enforces strict pre-existing bootId/hostInstanceId proof on not_received, blocks duplicate/mutating reassignment (409), and enforces terminal monotonicity + idempotent replay', async () => {
    const dataDir = makeTempDir('lattice-c2r1-data-d-');
    const root = makeTempDir('lattice-c2r1-root-d-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey1 = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const pairingKey2 = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const protector = new MemoryProtector();

    const server1 = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey: pairingKey1,
      processInspector: makeFastInspector(),
    });
    openServers.push(server1);
    const ready1 = await server1.start();

    // Separate replacement host process with DIFFERENT bootId & DIFFERENT hostInstanceId (and no shared stateDir)
    const replacementServer = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey: pairingKey2,
      processInspector: makeFastInspector(),
    });
    openServers.push(replacementServer);
    const readyReplacement = await replacementServer.start();
    expect(readyReplacement.bootId).not.toBe(ready1.bootId);
    expect(readyReplacement.hostInstanceId).not.toBe(ready1.hostInstanceId);

    // Pair healthy host B too so we can test cross-host blind mutating reassignment blocking (409)
    const pairingKeyB = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const serverB = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey: pairingKeyB,
      processInspector: makeFastInspector(),
    });
    openServers.push(serverB);
    const readyB = await serverB.start();

    let dropNextSubmit = false;
    const inner = new LoopbackHttpHostTransport();
    const flakyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      async submitOperation(endpoint: string, token: string, req: Parameters<LoopbackHttpHostTransport['submitOperation']>[2]) {
        if (dropNextSubmit) {
          dropNextSubmit = false;
          throw new Error('Simulated pre-response disconnect');
        }
        return await inner.submitOperation(endpoint, token, req);
      },
    });

    const appHarness = mountHeadlessHostApp({ dataDir, protector, transport: flakyTransport });
    expect((await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_strict_a',
      label: 'Strict Proof Host A',
      endpoint: ready1.endpoint,
      pairingKey: pairingKey1,
      allowedRoots: [root],
    })).status).toBe(201);
    expect((await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_strict_b',
      label: 'Strict Proof Host B',
      endpoint: readyB.endpoint,
      pairingKey: pairingKeyB,
      allowedRoots: [root],
    })).status).toBe(201);

    // 1. Submit an op that disconnects before remote ACK -> becomes uncertain_unreachable with pre-existing bootId/hostInstanceId
    dropNextSubmit = true;
    const droppedRes = await appHarness.reqJson('POST', '/api/headless-hosts/host_strict_a/operations', {
      operationId: 'op_unproven_not_rec',
      orderingScope: 'worktree:strict-scope',
      provider: 'claude',
      worktreePath: wt,
      mutating: true,
    });
    expect(droppedRes.status).toBe(500);
    const opBefore = appHarness.executionHost.getOperation('op_unproven_not_rec')!;
    expect(opBefore.state).toBe('uncertain_unreachable');
    expect(opBefore.remoteBootId).toBe(ready1.bootId);
    expect(opBefore.hostInstanceId).toBe(ready1.hostInstanceId);

    // 2. Replacement host process with DIFFERENT Ed25519 key MUST fail closed with 403 HOST_IDENTITY_MISMATCH
    //    on POST /hosts/:id/reconnect (ZERO credentials sent), and a different hostInstanceId response
    //    MUST keep op_unproven_not_rec uncertain_unreachable and block duplicate/mutating reassignment (409)!
    const reattachReplacement = await appHarness.reqJson('POST', '/api/headless-hosts/host_strict_a/reconnect', {
      pairingKey: pairingKey2,
      endpoint: readyReplacement.endpoint,
    });
    expect(reattachReplacement.status).toBe(403);
    expect(reattachReplacement.json.code).toBe('HOST_IDENTITY_MISMATCH');

    const afterDiffInstanceNotRec = appHarness.executionHost.applyRecoveredOperationState('op_unproven_not_rec', {
      status: 'not_received',
      hostId: 'host_strict_a',
      events: [],
      bootId: readyReplacement.bootId,
      hostInstanceId: readyReplacement.hostInstanceId,
      fencingEpoch: 2,
      durableReceiptKnown: true,
    });
    expect(afterDiffInstanceNotRec.state).toBe('uncertain_unreachable');
    // Pre-existing bootId/hostInstanceId MUST NOT have been overwritten by not_received!
    expect(appHarness.executionHost.getOperation('op_unproven_not_rec')?.remoteBootId).toBe(ready1.bootId);
    expect(appHarness.executionHost.getOperation('op_unproven_not_rec')?.hostInstanceId).toBe(ready1.hostInstanceId);

    // Blind mutating reassignment to healthy host_strict_b MUST be blocked with 409!
    const reassignBlocked = await appHarness.reqJson('POST', '/api/headless-hosts/host_strict_b/operations', {
      operationId: 'op_reassign_blocked',
      orderingScope: 'worktree:strict-scope',
      provider: 'claude',
      worktreePath: wt,
      mutating: true,
    });
    expect(reassignBlocked.status).toBe(409);
    expect(reassignBlocked.json.code).toBe('HOST_UNCERTAIN_UNREACHABLE');

    // 3. Unknown original boot (no prior remoteBootId/hostInstanceId) receiving not_received ->
    //    NEVER self-populates bootId/hostInstanceId and MUST stay uncertain_unreachable!
    const tokB = appHarness.registry.issueSessionToken('host_strict_b', ['execute', 'artifact'], 300).token;
    appHarness.executionHost.submitOperation({
      operationId: 'op_no_prior_boot',
      orderingScope: 'worktree:no-prior',
      hostId: 'host_strict_b',
      sessionToken: tokB,
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: wt,
      initialState: 'submitting',
    });
    appHarness.executionHost.markOperationUncertain('op_no_prior_boot', 'Lost before boot identity recorded');
    const afterUnknownNotRec = appHarness.executionHost.applyRecoveredOperationState('op_no_prior_boot', {
      status: 'not_received',
      events: [],
      bootId: 'boot_forged_replacement',
      hostInstanceId: 'inst_forged_replacement',
      fencingEpoch: 99,
      durableReceiptKnown: true,
    });
    expect(afterUnknownNotRec.state).toBe('uncertain_unreachable');
    expect(afterUnknownNotRec.remoteBootId).toBeUndefined();
    expect(afterUnknownNotRec.hostInstanceId).toBeUndefined();

    // 4. Terminal monotonicity & termination_uncertain protection + idempotent replay:
    //    - termination_uncertain NEVER silently becomes not_received even from same bootId!
    appHarness.executionHost.markOperationTerminationUncertain('op_no_prior_boot', 'Process exit unverified');
    const termAfterNotRec = appHarness.executionHost.applyRecoveredOperationState('op_no_prior_boot', {
      status: 'not_received',
      events: [],
      bootId: readyB.bootId,
      hostInstanceId: readyB.hostInstanceId,
      fencingEpoch: 1,
      durableReceiptKnown: true,
    });
    expect(termAfterNotRec.state).toBe('termination_uncertain');

    //    - Completed/stopped/failed terminal states NEVER regress, and duplicate events are deduplicated!
    const doneOp = await appHarness.reqJson('POST', '/api/headless-hosts/host_strict_b/operations', {
      operationId: 'op_monotonic_done',
      orderingScope: 'worktree:monotonic',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-artifact', artifactRelativePath: 'out/mono.txt', artifactContent: 'done' },
    });
    expect(doneOp.status).toBe(201);
    let finalOp = appHarness.executionHost.getOperation('op_monotonic_done')!;
    for (let i = 0; i < 30 && finalOp.state !== 'completed'; i++) {
      const s = await appHarness.reqJson('GET', '/api/headless-hosts/operations/op_monotonic_done?sync=1');
      finalOp = s.json.operation as typeof finalOp;
      if (finalOp.state === 'completed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(finalOp.state).toBe('completed');
    const seqsBefore = finalOp.events.map((e) => e.seq);

    // Attempt regressing completed -> running, termination_uncertain, not_received, failed + replaying duplicate seqs
    for (const staleStatus of ['running', 'starting', 'termination_uncertain', 'not_received', 'failed', 'stopped'] as const) {
      const regressed = appHarness.executionHost.applyRecoveredOperationState('op_monotonic_done', {
        status: staleStatus,
        events: finalOp.events,
        bootId: readyB.bootId,
        hostInstanceId: readyB.hostInstanceId,
        fencingEpoch: 1,
        durableReceiptKnown: true,
      });
      expect(regressed.state).toBe('completed');
      expect(regressed.events.map((e) => e.seq)).toEqual(seqsBefore);
    }
  }, 25_000);
});

interface RogueCapture {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

async function startRogueLoopbackHttpServer(
  handler?: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ readonly endpoint: string; readonly captures: RogueCapture[] }> {
  const captures: RogueCapture[] = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      captures.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: { ...req.headers },
        body,
      });
      if (handler) {
        handler(req, body, res);
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
  });
  openNetServers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as net.AddressInfo;
  return { endpoint: `http://127.0.0.1:${addr.port}`, captures };
}

async function startLoopbackTcpForwarder(targetPort: number): Promise<{ readonly endpoint: string; readonly port: number; readonly close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((client) => {
    const upstream = net.createConnection({ host: '127.0.0.1', port: targetPort });
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.pipe(client);
    const cleanup = () => {
      sockets.delete(client);
      sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on('error', cleanup);
    upstream.on('error', cleanup);
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  openNetServers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as net.AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

describe('C3R-1: Authenticated Endpoint Rebinding, Zero Credential Leakage, Operation Identity & Fail-Closed Recovery Vault', () => {
  it('a) rejects arbitrary endpoint overrides on mounted GET /operations/:id?sync=1 and POST /operations/:id/stop with ZERO credential bytes sent to a rogue loopback server', async () => {
    const dataDir = makeTempDir('lattice-c3r1-data-a-');
    const root = makeTempDir('lattice-c3r1-root-a-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const protector = new MemoryProtector();

    const server = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      processInspector: makeFastInspector(),
    });
    openServers.push(server);
    const ready = await server.start();

    const rogue = await startRogueLoopbackHttpServer();
    const app1 = mountHeadlessHostApp({ dataDir, protector });
    expect((await app1.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_c3r1_no_override',
      label: 'No Override Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    })).status).toBe(201);

    const submitRes = await app1.reqJson('POST', '/api/headless-hosts/host_c3r1_no_override/operations', {
      operationId: 'op_c3r1_override_test',
      orderingScope: 'worktree:override',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    expect(submitRes.status).toBe(201);

    // 1. Active session: query ?endpoint=, header x-lattice-host-endpoint, and POST /stop body/query/header overrides MUST all fail closed (400 INVALID_INPUT)
    const getQueryOverride = await app1.reqJson(
      'GET',
      `/api/headless-hosts/operations/op_c3r1_override_test?sync=1&endpoint=${encodeURIComponent(rogue.endpoint)}`,
    );
    expect(getQueryOverride.status).toBe(400);
    expect(getQueryOverride.json.code).toBe('INVALID_INPUT');

    const getHeaderOverride = await app1.reqJson(
      'GET',
      '/api/headless-hosts/operations/op_c3r1_override_test?sync=1',
      undefined,
      { 'x-lattice-host-endpoint': rogue.endpoint },
    );
    expect(getHeaderOverride.status).toBe(400);
    expect(getHeaderOverride.json.code).toBe('INVALID_INPUT');

    const stopBodyOverride = await app1.reqJson(
      'POST',
      '/api/headless-hosts/operations/op_c3r1_override_test/stop',
      { reason: 'Rogue redirect attempt', endpoint: rogue.endpoint },
    );
    expect(stopBodyOverride.status).toBe(400);
    expect(stopBodyOverride.json.code).toBe('INVALID_INPUT');

    const stopHeaderOverride = await app1.reqJson(
      'POST',
      '/api/headless-hosts/operations/op_c3r1_override_test/stop',
      { reason: 'Rogue header attempt' },
      { 'x-lattice-host-endpoint': rogue.endpoint },
    );
    expect(stopHeaderOverride.status).toBe(400);
    expect(stopHeaderOverride.json.code).toBe('INVALID_INPUT');

    const stopQueryOverride = await app1.reqJson(
      'POST',
      `/api/headless-hosts/operations/op_c3r1_override_test/stop?endpoint=${encodeURIComponent(rogue.endpoint)}`,
      { reason: 'Rogue query attempt' },
    );
    expect(stopQueryOverride.status).toBe(400);
    expect(stopQueryOverride.json.code).toBe('INVALID_INPUT');

    // 2. Recovery-only mode after restart: overrides STILL fail closed with ZERO requests to rogue server!
    await app1.coordinator.shutdown({ timeoutMs: 500 });
    app1.db.close();
    openDbs.pop();

    const app2 = mountHeadlessHostApp({ dataDir, protector });
    const recGetOverride = await app2.reqJson(
      'GET',
      `/api/headless-hosts/operations/op_c3r1_override_test?sync=1&endpoint=${encodeURIComponent(rogue.endpoint)}`,
    );
    expect(recGetOverride.status).toBe(400);
    expect(recGetOverride.json.code).toBe('INVALID_INPUT');

    const recStopOverride = await app2.reqJson(
      'POST',
      '/api/headless-hosts/operations/op_c3r1_override_test/stop',
      { reason: 'Rogue recovery attempt', endpoint: rogue.endpoint },
    );
    expect(recStopOverride.status).toBe(400);
    expect(recStopOverride.json.code).toBe('INVALID_INPUT');

    // Rogue loopback server received ZERO requests and ZERO credential bytes!
    expect(rogue.captures).toHaveLength(0);

    // Cleanly stop via authenticated persisted endpoint
    const legitStop = await app2.reqJson('POST', '/api/headless-hosts/operations/op_c3r1_override_test/stop', {
      reason: 'Cleanup',
    });
    expect(legitStop.status).toBe(200);
    expect(legitStop.json.stopped).toBe(true);
  }, 25_000);

  it('b) authenticates a legitimate re-established SSH loopback port via Ed25519 POST /v1/identity/challenge FIRST, persists verified endpoint, then recovers & stops cleanly', async () => {
    const dataDir = makeTempDir('lattice-c3r1-data-b-');
    const root = makeTempDir('lattice-c3r1-root-b-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const protector = new MemoryProtector();

    const server = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      processInspector: makeFastInspector(),
    });
    openServers.push(server);
    const ready = await server.start();

    // Simulate owner SSH loopback tunnel #1 forwarding to the running lattice-host
    const tunnel1 = await startLoopbackTcpForwarder(ready.port);
    const app1 = mountHeadlessHostApp({ dataDir, protector });
    expect((await app1.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_c3r1_ssh_rebind',
      label: 'SSH Rebind Host',
      endpoint: tunnel1.endpoint,
      pairingKey,
      allowedRoots: [root],
      transport: 'ssh_tunnel',
    })).status).toBe(201);

    const submitRes = await app1.reqJson('POST', '/api/headless-hosts/host_c3r1_ssh_rebind/operations', {
      operationId: 'op_c3r1_rebind_op',
      orderingScope: 'worktree:rebind',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    expect(submitRes.status).toBe(201);
    const childPid = (submitRes.json.operation as { processIdentity?: { pid: number } }).processIdentity!.pid;
    expect(isTaskPidAlive(childPid)).toBe(true);

    // Tear down tunnel #1 AND restart coordinator (no active in-memory session; old tunnel port is dead!)
    await tunnel1.close();
    await app1.coordinator.shutdown({ timeoutMs: 500 });
    app1.db.close();
    openDbs.pop();

    // Establish new owner SSH loopback tunnel #2 on a brand-new loopback port forwarding to the same running host
    const tunnel2 = await startLoopbackTcpForwarder(ready.port);
    expect(tunnel2.endpoint).not.toBe(tunnel1.endpoint);

    const callOrder: string[] = [];
    const inner = new LoopbackHttpHostTransport();
    const orderSpy: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      requestIdentityChallenge(endpoint: string, req: Parameters<LoopbackHttpHostTransport['requestIdentityChallenge']>[1]) {
        callOrder.push(`identity_challenge:${endpoint}`);
        return inner.requestIdentityChallenge(endpoint, req);
      },
      queryOperationWithRecovery(endpoint: string, token: string, opId: string, afterSeq: number) {
        callOrder.push(`query_recovery:${endpoint}`);
        return inner.queryOperationWithRecovery(endpoint, token, opId, afterSeq);
      },
      stopOperationWithRecovery(endpoint: string, token: string, opId: string, reason?: string) {
        callOrder.push(`stop_recovery:${endpoint}`);
        return inner.stopOperationWithRecovery(endpoint, token, opId, reason);
      },
    });

    const app2 = mountHeadlessHostApp({ dataDir, protector, transport: orderSpy });

    // Rebind via approved POST /headless-hosts/:id/reconnect -> MUST run Ed25519 challenge BEFORE recovery query!
    const reconRes = await app2.reqJson('POST', '/api/headless-hosts/host_c3r1_ssh_rebind/reconnect', {
      endpoint: tunnel2.endpoint,
    });
    expect(reconRes.status).toBe(200);
    expect(reconRes.json.mode).toBe('recovery_only');
    expect(reconRes.json.executionRestored).toBe(false);
    expect(callOrder[0]).toBe(`identity_challenge:${tunnel2.endpoint}`);
    expect(callOrder[1]).toBe(`query_recovery:${tunnel2.endpoint}`);

    // Verify new endpoint was durably persisted into SecretStore
    const persistedVault = JSON.parse((await app2.secretStore.get())!) as Record<string, { endpoint: string }>;
    expect(persistedVault.host_c3r1_ssh_rebind?.endpoint).toBe(tunnel2.endpoint);

    // Now mounted GET ?sync=1 and POST /stop (with ZERO endpoint override!) use the authenticated rebound endpoint!
    const syncAfterRebind = await app2.reqJson('GET', '/api/headless-hosts/operations/op_c3r1_rebind_op?sync=1');
    expect(syncAfterRebind.status).toBe(200);
    expect((syncAfterRebind.json.operation as { state: string }).state).toBe('running');

    const stopAfterRebind = await app2.reqJson('POST', '/api/headless-hosts/operations/op_c3r1_rebind_op/stop', {
      reason: 'Stopped cleanly after authenticated SSH loopback rebind',
    });
    expect(stopAfterRebind.status).toBe(200);
    expect(stopAfterRebind.json.stopped).toBe(true);
    expect(stopAfterRebind.json.verified).toBe(true);
    expect(isTaskPidAlive(childPid)).toBe(false);
    expect(callOrder).toContain(`stop_recovery:${tunnel2.endpoint}`);
  }, 25_000);

  it('c) fails closed (403 HOST_IDENTITY_MISMATCH) with ZERO credential bytes sent when POST /hosts/:id/reconnect targets a wrong-key rogue loopback server', async () => {
    const dataDir = makeTempDir('lattice-c3r1-data-c-');
    const root = makeTempDir('lattice-c3r1-root-c-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const protector = new MemoryProtector();

    const legitServer = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      processInspector: makeFastInspector(),
    });
    openServers.push(legitServer);
    const legitReady = await legitServer.start();

    // Rogue HTTP server mimicking /v1/identity/challenge with a DIFFERENT Ed25519 keypair!
    const rogueKp = crypto.generateKeyPairSync('ed25519');
    const roguePubPem = rogueKp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const rogueServer = await startRogueLoopbackHttpServer((req, body, res) => {
      if (req.method === 'POST' && req.url === '/v1/identity/challenge') {
        const parsed = JSON.parse(body || '{}') as { hostId?: string; nonce?: string };
        const payload = `lattice-aspect-host-rebind-v1:${parsed.hostId ?? ''}:${parsed.nonce ?? ''}:inst_rogue:boot_rogue`;
        const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), rogueKp.privateKey).toString('base64');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          hostId: parsed.hostId ?? 'host_c3r1_rogue_target',
          hostInstanceId: 'inst_rogue',
          bootId: 'boot_rogue',
          fencingEpoch: 1,
          publicKeyPem: roguePubPem,
          signatureBase64: sig,
        }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'completed', events: [] }));
    });

    const appHarness = mountHeadlessHostApp({ dataDir, protector });
    expect((await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_c3r1_rogue_target',
      label: 'Legit Host',
      endpoint: legitReady.endpoint,
      pairingKey,
      allowedRoots: [root],
    })).status).toBe(201);

    // Attempt reconnect to wrong-key rogue server (both active-session rebind AND explicit pairingKey reattach!)
    const rebindActive = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_rogue_target/reconnect', {
      endpoint: rogueServer.endpoint,
    });
    expect(rebindActive.status).toBe(403);
    expect(rebindActive.json.code).toBe('HOST_IDENTITY_MISMATCH');

    const rebindWithPairingKey = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_rogue_target/reconnect', {
      endpoint: rogueServer.endpoint,
      pairingKey: 'lhp_super_secret_pairing_key_must_not_leak',
    });
    expect(rebindWithPairingKey.status).toBe(403);
    expect(rebindWithPairingKey.json.code).toBe('HOST_IDENTITY_MISMATCH');

    // Verify ONLY /v1/identity/challenge was ever called on rogue server, with ZERO credential bytes!
    expect(rogueServer.captures.length).toBe(2);
    for (const cap of rogueServer.captures) {
      expect(cap.url).toBe('/v1/identity/challenge');
      expect(cap.headers.authorization).toBeUndefined();
      expect(cap.headers['x-lattice-recovery-token']).toBeUndefined();
      expect(cap.body).not.toContain('lht_');
      expect(cap.body).not.toContain('lhr_');
      expect(cap.body).not.toContain('lhp_super_secret_pairing_key_must_not_leak');
      expect(JSON.stringify(cap.headers)).not.toContain('lht_');
      expect(JSON.stringify(cap.headers)).not.toContain('lhr_');
    }

    // Stored SecretStore endpoint MUST remain the original authenticated legitReady.endpoint!
    const vaultAfter = JSON.parse((await appHarness.secretStore.get())!) as Record<string, { endpoint: string }>;
    expect(vaultAfter.host_c3r1_rogue_target?.endpoint).toBe(legitReady.endpoint);
  }, 25_000);

  it('d) prevents a different hostInstanceId (or hostId) from falsely settling an old operation as completed/failed/stopped/running/not_received', async () => {
    const dataDir = makeTempDir('lattice-c3r1-data-d-');
    const root = makeTempDir('lattice-c3r1-root-d-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKeyA = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const pairingKeyB = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const protector = new MemoryProtector();

    const serverA = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey: pairingKeyA,
      processInspector: makeFastInspector(),
    });
    openServers.push(serverA);
    const readyA = await serverA.start();

    const serverB = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey: pairingKeyB,
      processInspector: makeFastInspector(),
    });
    openServers.push(serverB);
    const readyB = await serverB.start();

    const appHarness = mountHeadlessHostApp({ dataDir, protector });
    expect((await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_c3r1_inst_a',
      label: 'Instance A',
      endpoint: readyA.endpoint,
      pairingKey: pairingKeyA,
      allowedRoots: [root],
    })).status).toBe(201);
    expect((await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_c3r1_inst_b',
      label: 'Instance B',
      endpoint: readyB.endpoint,
      pairingKey: pairingKeyB,
      allowedRoots: [root],
    })).status).toBe(201);

    const submitRes = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_inst_a/operations', {
      operationId: 'op_c3r1_inst_fence',
      orderingScope: 'worktree:inst-fence',
      provider: 'claude',
      worktreePath: wt,
      mutating: true,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    expect(submitRes.status).toBe(201);
    const recordedOp = appHarness.executionHost.getOperation('op_c3r1_inst_fence')!;
    expect(recordedOp.hostInstanceId).toBe(readyA.hostInstanceId);

    // Mark uncertain so fence blocks mutating reassignment
    appHarness.executionHost.markUnreachable('host_c3r1_inst_a', 'Simulated partition');
    expect(appHarness.executionHost.getOperation('op_c3r1_inst_fence')?.state).toBe('uncertain_unreachable');

    // Attempt settling with DIFFERENT hostInstanceId for every terminal AND active state -> MUST stay uncertain_unreachable!
    for (const forgedStatus of ['completed', 'failed', 'stopped', 'running', 'starting', 'not_received'] as const) {
      const afterForged = appHarness.executionHost.applyRecoveredOperationState('op_c3r1_inst_fence', {
        status: forgedStatus,
        hostId: 'host_c3r1_inst_a',
        hostInstanceId: 'inst_completely_different_host',
        bootId: readyA.bootId,
        fencingEpoch: 1,
        durableReceiptKnown: true,
        events: [{ operationId: 'op_c3r1_inst_fence', seq: 99, at: new Date().toISOString(), type: 'completed' }],
      });
      expect(afterForged.state).toBe('uncertain_unreachable');
      expect(afterForged.hostInstanceId).toBe(readyA.hostInstanceId);
      expect(afterForged.events.some((e) => e.seq === 99)).toBe(false);
    }

    // Attempt settling with MISSING hostInstanceId or WRONG hostId -> MUST stay uncertain_unreachable!
    const afterMissingInst = appHarness.executionHost.applyRecoveredOperationState('op_c3r1_inst_fence', {
      status: 'completed',
      hostId: 'host_c3r1_inst_a',
      bootId: readyA.bootId,
      fencingEpoch: 1,
    });
    expect(afterMissingInst.state).toBe('uncertain_unreachable');

    const afterWrongHostId = appHarness.executionHost.applyRecoveredOperationState('op_c3r1_inst_fence', {
      status: 'completed',
      hostId: 'host_c3r1_inst_b',
      hostInstanceId: readyA.hostInstanceId,
      bootId: readyA.bootId,
      fencingEpoch: 1,
    });
    expect(afterWrongHostId.state).toBe('uncertain_unreachable');

    // Mutating reassignment on healthy host B MUST STILL be blocked (409 HOST_UNCERTAIN_UNREACHABLE)!
    const blockedReassign = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_inst_b/operations', {
      operationId: 'op_c3r1_reassign_blocked',
      orderingScope: 'worktree:inst-fence',
      provider: 'claude',
      worktreePath: wt,
      mutating: true,
    });
    expect(blockedReassign.status).toBe(409);
    expect(blockedReassign.json.code).toBe('HOST_UNCERTAIN_UNREACHABLE');

    // Stop cleanly on genuine host A (whose POST /v1/operations/:id/stop includes matching hostId & hostInstanceId)
    const realStop = await appHarness.reqJson('POST', '/api/headless-hosts/operations/op_c3r1_inst_fence/stop', {
      reason: 'Cleanup genuine host A',
    });
    expect(realStop.status).toBe(200);
    expect(realStop.json.stopped).toBe(true);
    expect((realStop.json.operation as { state: string }).state).toBe('stopped');
  }, 25_000);

  it('e) fails closed (503 RECOVERY_VAULT_UNAVAILABLE) without admitting an active session on SecretStore write failure, and NEVER wipes existing valid vault entries on failed read', async () => {
    const dataDir = makeTempDir('lattice-c3r1-data-e-');
    const root = makeTempDir('lattice-c3r1-root-e-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey1 = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const pairingKey2 = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const pairingKey3 = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const baseProtector = new MemoryProtector();
    let failProtect = false;
    let failUnprotect = false;
    const controllableProtector: SecretProtector = {
      kind: 'memory-test',
      protect: async (plain: string) => {
        if (failProtect) throw Object.assign(new Error('Simulated DPAPI write failure'), { code: 'UNAVAILABLE' });
        return await baseProtector.protect(plain);
      },
      unprotect: async (cipher: string) => {
        if (failUnprotect) throw Object.assign(new Error('Simulated DPAPI decrypt failure'), { code: 'UNAVAILABLE' });
        return await baseProtector.unprotect(cipher);
      },
    };

    const server1 = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey: pairingKey1, processInspector: makeFastInspector() });
    const server2 = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey: pairingKey2, processInspector: makeFastInspector() });
    const server3 = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey: pairingKey3, processInspector: makeFastInspector() });
    openServers.push(server1, server2, server3);
    const ready1 = await server1.start();
    const ready2 = await server2.start();
    const ready3 = await server3.start();

    const appHarness = mountHeadlessHostApp({ dataDir, protector: controllableProtector });

    // 1. Pair host 1 cleanly -> valid entry saved in SecretStore
    expect((await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_c3r1_vault_1',
      label: 'Vault Host 1',
      endpoint: ready1.endpoint,
      pairingKey: pairingKey1,
      allowedRoots: [root],
    })).status).toBe(201);
    const vaultBefore = JSON.parse((await appHarness.secretStore.get())!) as Record<string, { endpoint: string; recoveryToken: string }>;
    expect(vaultBefore.host_c3r1_vault_1?.endpoint).toBe(ready1.endpoint);
    const host1RecoveryToken = vaultBefore.host_c3r1_vault_1!.recoveryToken;

    // 2. Simulate SecretStore WRITE failure during pairing of host 2 -> MUST fail closed (503 RECOVERY_VAULT_UNAVAILABLE)
    //    WITHOUT admitting an active session!
    failProtect = true;
    const failedPairWrite = await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_c3r1_vault_2',
      label: 'Vault Host 2 Write Fail',
      endpoint: ready2.endpoint,
      pairingKey: pairingKey2,
      allowedRoots: [root],
    });
    expect(failedPairWrite.status).toBe(503);
    expect(failedPairWrite.json.code).toBe('RECOVERY_VAULT_UNAVAILABLE');

    const host2State = appHarness.coordinator.listHostsWithState().find((h) => h.hostId === 'host_c3r1_vault_2');
    expect(host2State?.hasActiveSession).toBe(false);
    const opOnHost2 = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_vault_2/operations', {
      operationId: 'op_must_not_admit',
      orderingScope: 'worktree:vault2',
      provider: 'claude',
      worktreePath: wt,
    });
    expect(opOnHost2.status).toBe(403);
    expect(opOnHost2.json.code).toBe('HOST_NOT_PAIRED');

    // 3. Simulate SecretStore WRITE failure during authenticated endpoint rebind of host 1 ->
    //    MUST fail closed (503 RECOVERY_VAULT_UNAVAILABLE) and preserve original endpoint!
    const tunnelForHost1 = await startLoopbackTcpForwarder(ready1.port);
    const failedRebindWrite = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_vault_1/reconnect', {
      endpoint: tunnelForHost1.endpoint,
    });
    expect(failedRebindWrite.status).toBe(503);
    expect(failedRebindWrite.json.code).toBe('RECOVERY_VAULT_UNAVAILABLE');
    failProtect = false;

    const vaultAfterWriteFail = JSON.parse((await appHarness.secretStore.get())!) as Record<string, { endpoint: string; recoveryToken: string }>;
    expect(vaultAfterWriteFail.host_c3r1_vault_1?.endpoint).toBe(ready1.endpoint);
    expect(vaultAfterWriteFail.host_c3r1_vault_1?.recoveryToken).toBe(host1RecoveryToken);

    // 4. Simulate SecretStore READ/DECRYPT failure during pairing of host 3 ->
    //    MUST fail closed (503 RECOVERY_VAULT_UNAVAILABLE), NOT admit active session, and NEVER wipe host 1's valid vault entry!
    failUnprotect = true;
    const failedPairRead = await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_c3r1_vault_3',
      label: 'Vault Host 3 Read Fail',
      endpoint: ready3.endpoint,
      pairingKey: pairingKey3,
      allowedRoots: [root],
    });
    expect(failedPairRead.status).toBe(503);
    expect(failedPairRead.json.code).toBe('RECOVERY_VAULT_UNAVAILABLE');
    expect(appHarness.coordinator.listHostsWithState().find((h) => h.hostId === 'host_c3r1_vault_3')?.hasActiveSession).toBe(false);

    // Restore read -> host 1's valid vault entry is 100% preserved (NEVER wiped)!
    failUnprotect = false;
    await appHarness.secretStore.check();
    const vaultAfterReadFail = JSON.parse((await appHarness.secretStore.get())!) as Record<string, { endpoint: string; recoveryToken: string }>;
    expect(vaultAfterReadFail.host_c3r1_vault_1).toMatchObject({
      endpoint: ready1.endpoint,
      recoveryToken: host1RecoveryToken,
    });
    expect(vaultAfterReadFail.host_c3r1_vault_3).toBeUndefined();
  }, 25_000);

  it('f) keeps scoped recovery working after authenticated rebind, session expiry, and host revocation without restoring execution authority', async () => {
    let nowMs = Date.parse('2026-12-09T12:00:00.000Z');
    const now = () => new Date(nowMs);
    const dataDir = makeTempDir('lattice-c3r1-data-f-');
    const root = makeTempDir('lattice-c3r1-root-f-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const protector = new MemoryProtector();

    let allowInspect = true;
    const baseInspector = makeFastInspector();
    const inspector: TaskProcessInspector = {
      isPidAlive: baseInspector.isPidAlive,
      readCreationTime: (pid) => (allowInspect ? baseInspector.readCreationTime(pid) : undefined),
      readIdentityAsync: async (pid) => {
        if (pid === process.pid) return { creationTime: 'host-ct', executable: process.execPath };
        return allowInspect ? await baseInspector.readIdentityAsync!(pid) : undefined;
      },
      sendSignal: baseInspector.sendSignal,
    };

    const server = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      processInspector: inspector,
      now,
    });
    openServers.push(server);
    const ready = await server.start();

    const tunnel1 = await startLoopbackTcpForwarder(ready.port);
    const appHarness = mountHeadlessHostApp({ dataDir, protector, now });
    expect((await appHarness.reqJson('POST', '/api/headless-hosts/pair', {
      hostId: 'host_c3r1_exp_rev',
      label: 'C3R-1 Expiry & Revoke Host',
      endpoint: tunnel1.endpoint,
      pairingKey,
      allowedRoots: [root],
      transport: 'ssh_tunnel',
      tokenTtlSeconds: 60,
    })).status).toBe(201);

    const opRes = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_exp_rev/operations', {
      operationId: 'op_c3r1_exp_rev_1',
      orderingScope: 'worktree:c3r1-exp-rev',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    expect(opRes.status).toBe(201);
    const childPid = (opRes.json.operation as { processIdentity?: { pid: number } }).processIdentity!.pid;

    // Expire execution session token, switch SSH loopback tunnel port, and rebind via Ed25519 challenge!
    nowMs += 65_000;
    await tunnel1.close();
    const tunnel2 = await startLoopbackTcpForwarder(ready.port);

    const rebindExpired = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_exp_rev/reconnect', {
      endpoint: tunnel2.endpoint,
    });
    expect(rebindExpired.status).toBe(200);
    expect(rebindExpired.json.mode).toBe('recovery_only');
    expect(rebindExpired.json.executionRestored).toBe(false);

    // Sync works after expiry over the rebound authenticated endpoint (NO endpoint override)
    const syncAfterExp = await appHarness.reqJson('GET', '/api/headless-hosts/operations/op_c3r1_exp_rev_1?sync=1');
    expect(syncAfterExp.status).toBe(200);
    expect((syncAfterExp.json.operation as { state: string }).state).toBe('running');

    // Revoke host while inspection is blocked -> operation stays uncertain, execution remains denied
    allowInspect = false;
    const revokeRes = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_exp_rev/revoke', {
      reason: 'Revoked after rebind & expiry',
    });
    expect(revokeRes.status).toBe(200);

    const submitRevoked = await appHarness.reqJson('POST', '/api/headless-hosts/host_c3r1_exp_rev/operations', {
      operationId: 'op_c3r1_denied_after_revoke',
      orderingScope: 'worktree:denied',
      provider: 'claude',
      worktreePath: wt,
    });
    expect(submitRevoked.status).toBe(403);
    expect(submitRevoked.json.code).toBe('HOST_REVOKED');

    // Restore inspection -> scoped recovery GET ?sync=1 and POST /stop STILL succeed after revocation!
    allowInspect = true;
    const syncAfterRevoke = await appHarness.reqJson('GET', '/api/headless-hosts/operations/op_c3r1_exp_rev_1?sync=1');
    expect(syncAfterRevoke.status).toBe(200);

    const stopAfterRevoke = await appHarness.reqJson('POST', '/api/headless-hosts/operations/op_c3r1_exp_rev_1/stop', {
      reason: 'Scoped recovery stop after rebind, expiry, and revocation',
    });
    expect(stopAfterRevoke.status).toBe(200);
    expect(stopAfterRevoke.json.stopped).toBe(true);
    expect(stopAfterRevoke.json.verified).toBe(true);
    expect((stopAfterRevoke.json.operation as { state: string }).state).toBe('stopped');
    expect(isTaskPidAlive(childPid)).toBe(false);
  }, 25_000);
});
