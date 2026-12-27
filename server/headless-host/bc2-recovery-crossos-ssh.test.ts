import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildHeadlessHost } from '../../scripts/build-headless-host.mjs';
import { buildSanitizedSshEnv } from './ssh-transport.js';
import { LatticeDb } from '../db/lattice-db.js';
import {
  assertPathWithinAllowedRoots,
  buildCliCapabilities,
  buildSshLoopbackForwardArgs,
  captureTaskProcessIdentity,
  HeadlessExecutionHost,
  HeadlessHostAllowlistError,
  HeadlessHostCoordinator,
  HeadlessHostLoopbackServer,
  HeadlessHostRegistry,
  HeadlessHostTransportError,
  isTaskPidAlive,
  LoopbackHttpHostTransport,
  normalizeRemotePath,
  parseHeadlessHostCliArgs,
  resolveOrWritePairingKeyFile,
  SshLoopbackHttpHostTransport,
  SshLoopbackTunnel,
  SshLoopbackTunnelManager,
  terminateVerifiedTaskProcess,
  validateAllowedRoots,
  type SshChildProcessLike,
  type TaskProcessInspector,
  type SshSpawnOptions,
  type VerifiedTaskProcessIdentity,
} from './index.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];
const openServers: HeadlessHostLoopbackServer[] = [];
const spawnedChildren: Array<{ child: ChildProcess; identity?: VerifiedTaskProcessIdentity }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openTempDb(dir?: string, now?: () => Date): { dir: string; db: LatticeDb } {
  const dbDir = dir ?? makeTempDir('lattice-bc2-db-');
  const db = LatticeDb.open(dbDir, now ? { now } : undefined);
  openDbs.push(db);
  return { dir: dbDir, db };
}

class FakeSshChild extends EventEmitter implements SshChildProcessLike {
  readonly pid = 99001;
  exitCode: number | null = null;
  killed = false;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];
  ignoreSigterm = false;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    if (signal === 'SIGTERM' && this.ignoreSigterm) {
      return true;
    }
    this.killed = true;
    this.exitCode = 0;
    queueMicrotask(() => {
      this.emit('exit', 0, typeof signal === 'string' ? signal : null);
    });
    return true;
  }

  simulateCrash(code: number, stderrMsg: string): void {
    this.exitCode = code;
    this.stderr.emit('data', Buffer.from(stderrMsg, 'utf8'));
    this.emit('exit', code, null);
  }
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const entry = spawnedChildren.pop()!;
    if (entry.child.exitCode === null && !entry.child.killed) {
      const id = entry.identity
        ?? (typeof entry.child.pid === 'number' ? captureTaskProcessIdentity(entry.child.pid, undefined, process.execPath) : undefined);
      if (id?.verified) {
        await terminateVerifiedTaskProcess(id, { graceMs: 3000 }).catch(() => undefined);
      }
    }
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

describe('BC-2: Durable Restart Recovery, BootId/Ledger Reconnect, Cross-OS Paths, Truthful Status/Capabilities, Protected Pairing & R13 SSH', () => {
  it('writes durable submitting intent BEFORE remote HTTP send and conservatively marks lost/post-await errors as uncertain_unreachable', async () => {
    const root = makeTempDir('lattice-bc2-submit-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const fastInspector: TaskProcessInspector = {
      isPidAlive: isTaskPidAlive,
      readCreationTime: (pid) => (isTaskPidAlive(pid) ? `fast-created-${pid}` : undefined),
      readExecutable: (pid) => (isTaskPidAlive(pid) ? process.execPath : undefined),
      readIdentity: (pid) => (isTaskPidAlive(pid) ? { creationTime: `fast-created-${pid}`, executable: process.execPath } : undefined),
      readIdentityAsync: async (pid) => (isTaskPidAlive(pid) ? { creationTime: `fast-created-${pid}`, executable: process.execPath } : undefined),
      readCreationTimeAsync: async (pid) => (isTaskPidAlive(pid) ? `fast-created-${pid}` : undefined),
      sendSignal: (pid, signal) => {
        try { process.kill(pid, signal); } catch { /* exited */ }
      },
    };
    const server = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey, processInspector: fastInspector });
    openServers.push(server);
    const ready = await server.start();

    const { db } = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });

    let observedOutboxStateDuringSend: string | undefined;
    let dropResponseAfterRemoteAccept = false;
    const inner = new LoopbackHttpHostTransport();
    const spyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      async submitOperation(endpoint: string, token: string, req: Parameters<LoopbackHttpHostTransport['submitOperation']>[2]) {
        const row = db.rawDb.prepare('SELECT state FROM outbox WHERE operation_id = ?').get(req.operationId) as { state: string } | undefined;
        observedOutboxStateDuringSend = row?.state;
        const realRes = await inner.submitOperation(endpoint, token, req);
        if (dropResponseAfterRemoteAccept) {
          throw new HeadlessHostTransportError('INVALID_RESPONSE', 'Simulated lost/truncated HTTP response after remote accept');
        }
        return realRes;
      },
    });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport: spyTransport });
    await coordinator.pairLoopbackHost({
      hostId: 'host_submit_truth',
      label: 'Submit Truth Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    });

    // 1. Normal submit: outbox MUST already contain 'submitting' BEFORE remote HTTP resolves!
    const opOk = await coordinator.submitOperation({
      operationId: 'op_truth_ok',
      orderingScope: 'worktree:ok',
      hostId: 'host_submit_truth',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-artifact', artifactRelativePath: 'out/ok.txt', artifactContent: 'ok' },
    });
    expect(observedOutboxStateDuringSend).toBe('submitting');
    expect(['running', 'completed']).toContain(opOk.state);
    expect(opOk.remoteBootId).toBe(ready.bootId);

    // 2. Lost response after remote host accepted -> MUST be classified conservatively as 'uncertain_unreachable' (NEVER 'failed'!)
    dropResponseAfterRemoteAccept = true;
    await expect(coordinator.submitOperation({
      operationId: 'op_lost_resp',
      orderingScope: 'worktree:lost',
      hostId: 'host_submit_truth',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 250, progressMessage: 'ran-despite-lost-resp' },
    })).rejects.toThrow(HeadlessHostTransportError);
    dropResponseAfterRemoteAccept = false;

    expect(executionHost.getOperation('op_lost_resp')?.state).toBe('uncertain_unreachable');

    // Blind mutating reassignment on same orderingScope MUST be refused!
    await expect(coordinator.submitOperation({
      operationId: 'op_lost_reassign',
      orderingScope: 'worktree:lost',
      hostId: 'host_submit_truth',
      provider: 'claude',
      worktreePath: wt,
      mutating: true,
    })).rejects.toMatchObject({ code: 'HOST_UNCERTAIN_UNREACHABLE' });

    // Reconnect reconciles the lost-response operation cleanly once remote finishes!
    await new Promise((r) => setTimeout(r, 400));
    const recon = await coordinator.reconnectHost('host_submit_truth');
    expect(recon.hostOnline).toBe(true);
    expect(executionHost.getOperation('op_lost_resp')?.state).toBe('completed');
  }, 20_000);

  it('keeps uncertain_unreachable when replacement host has a different bootId without durable ledger, but resolves with same bootId or --state-dir ledger', async () => {
    const root = makeTempDir('lattice-bc2-bootid-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey1 = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const server1 = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey: pairingKey1 });
    openServers.push(server1);
    const ready1 = await server1.start();

    const { db } = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });
    let token1 = '';
    const inner = new LoopbackHttpHostTransport();
    const spyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      activatePairing(endpoint: string, req: Parameters<LoopbackHttpHostTransport['activatePairing']>[1]) {
        token1 = req.sessionToken;
        return inner.activatePairing(endpoint, req);
      },
    });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport: spyTransport });
    await coordinator.pairLoopbackHost({
      hostId: 'host_boot_chk',
      label: 'BootId Host',
      endpoint: ready1.endpoint,
      pairingKey: pairingKey1,
      allowedRoots: [root],
    });

    // Record an op that we simulate as never reaching server1 (lost pre-delivery), then mark unreachable
    const op = executionHost.submitOperation({
      operationId: 'op_boot_uncertain',
      orderingScope: 'worktree:boot',
      hostId: 'host_boot_chk',
      sessionToken: token1,
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: wt,
      initialState: 'submitting',
      remoteBootId: ready1.bootId,
      hostInstanceId: ready1.hostInstanceId,
    });
    expect(op.state).toBe('submitting');
    executionHost.markUnreachable('host_boot_chk', 'Link dropped during submit');

    // Case A: Replacement host process (NEW bootId, durableReceiptKnown: false) returns not_received ->
    // MUST stay uncertain_unreachable and MUST continue blocking blind resubmit/reassignment!
    const reconDifferentBoot = await executionHost.reconcileOnReconnect('host_boot_chk', () => ({
      status: 'not_received',
      events: [],
      bootId: 'boot_replacement_process_different',
      hostInstanceId: 'inst_replacement',
      durableReceiptKnown: false,
    }));
    expect(reconDifferentBoot.hostOnline).toBe(false);
    expect(reconDifferentBoot.resolvedNotReceivedIds).toEqual([]);
    expect(reconDifferentBoot.stillUncertainIds).toEqual(['op_boot_uncertain']);
    expect(executionHost.getOperation('op_boot_uncertain')?.state).toBe('uncertain_unreachable');

    // Case B: Original live host process (SAME bootId) confirms not_received -> safely clears to not_received!
    const reconSameBoot = await coordinator.reconnectHost('host_boot_chk');
    expect(reconSameBoot.hostOnline).toBe(true);
    expect(reconSameBoot.resolvedNotReceivedIds).toEqual(['op_boot_uncertain']);
    expect(executionHost.getOperation('op_boot_uncertain')?.state).toBe('not_received');

    // Case C: Host with durable --state-dir receipt ledger restarts (NEW bootId, SAME hostInstanceId, durableReceiptKnown: true)
    const stateDir = makeTempDir('lattice-bc2-statedir-');
    const pkLedger1 = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const ledgerServer1 = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey: pkLedger1, stateDir });
    openServers.push(ledgerServer1);
    const lReady1 = await ledgerServer1.start();

    await coordinator.pairLoopbackHost({
      hostId: 'host_ledger',
      label: 'Ledger Host',
      endpoint: lReady1.endpoint,
      pairingKey: pkLedger1,
      allowedRoots: [root],
    });
    await coordinator.submitOperation({
      operationId: 'op_ledger_persisted',
      orderingScope: 'worktree:ledger1',
      hostId: 'host_ledger',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-artifact', artifactRelativePath: 'out/ledger.txt', artifactContent: 'durable-receipt' },
    });
    for (let i = 0; i < 30; i++) {
      const s = await coordinator.syncOperation('op_ledger_persisted');
      if (s.state === 'completed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await ledgerServer1.close();

    // Restart second server process against the SAME stateDir -> new bootId, SAME hostInstanceId!
    const pkLedger2 = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const ledgerServer2 = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey: pkLedger2, stateDir });
    openServers.push(ledgerServer2);
    const lReady2 = await ledgerServer2.start();
    expect(lReady2.bootId).not.toBe(lReady1.bootId);
    expect(lReady2.hostInstanceId).toBe(lReady1.hostInstanceId);

    // Pair/activate ledgerServer2 with the same hostId and verify persisted op is known while an unsubmitted op has durableReceiptKnown: true
    const tokLedger = registry.issueSessionToken('host_ledger', ['execute', 'artifact'], 300);
    await inner.requestPairingChallenge(lReady2.endpoint, {
      pairingKey: pkLedger2,
      hostId: 'host_ledger',
      challengeId: 'chal_reattach',
      challengePayload: 'reattach-payload',
    });
    await inner.activatePairing(lReady2.endpoint, {
      pairingKey: pkLedger2,
      hostId: 'host_ledger',
      sessionToken: tokLedger.token,
      fencingEpoch: 1,
      allowedRoots: [root],
    });

    const persistedQuery = await inner.queryOperation(lReady2.endpoint, tokLedger.token, 'op_ledger_persisted', 0);
    expect(persistedQuery.status).toBe('completed');
    expect(persistedQuery.durableReceiptKnown).toBe(true);

    const neverSentQuery = await inner.queryOperation(lReady2.endpoint, tokLedger.token, 'op_never_sent', 0);
    expect(neverSentQuery.status).toBe('not_received');
    expect(neverSentQuery.durableReceiptKnown).toBe(true);
    expect(neverSentQuery.hostInstanceId).toBe(lReady1.hostInstanceId);
  }, 20_000);

  it('rehydrates active/uncertain operations across coordinator restart from SQLite (ZERO plaintext tokens) and handles repeated reconnect/replay + truthful connectivity', async () => {
    const root = makeTempDir('lattice-bc2-restart-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const fastInspector: TaskProcessInspector = {
      isPidAlive: isTaskPidAlive,
      readCreationTime: (pid) => (isTaskPidAlive(pid) ? `fast-created-${pid}` : undefined),
      readExecutable: (pid) => (isTaskPidAlive(pid) ? process.execPath : undefined),
      readIdentity: (pid) => (isTaskPidAlive(pid) ? { creationTime: `fast-created-${pid}`, executable: process.execPath } : undefined),
      readIdentityAsync: async (pid) => (isTaskPidAlive(pid) ? { creationTime: `fast-created-${pid}`, executable: process.execPath } : undefined),
      readCreationTimeAsync: async (pid) => (isTaskPidAlive(pid) ? `fast-created-${pid}` : undefined),
      sendSignal: (pid, signal) => {
        try { process.kill(pid, signal); } catch { /* exited */ }
      },
    };
    const server = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey, processInspector: fastInspector });
    openServers.push(server);
    const ready = await server.start();

    const dbDir = makeTempDir('lattice-bc2-restart-db-');
    const { db: db1 } = openTempDb(dbDir);
    const reg1 = new HeadlessHostRegistry(db1);
    const exec1 = new HeadlessExecutionHost({ registry: reg1 });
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
    const coord1 = new HeadlessHostCoordinator({ registry: reg1, executionHost: exec1, transport: spyTransport });

    await coord1.pairLoopbackHost({
      hostId: 'host_restart_1',
      label: 'Restart Host 1',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    });
    expect(coord1.listHostsWithState()[0]?.connectivity).toBe('online');
    expect(coord1.listHostsWithState()[0]?.hasActiveSession).toBe(true);

    // Pair a second host directly in registry (NO active coordinator session!) -> MUST report 'disconnected', NEVER 'online'!
    const kp2 = crypto.generateKeyPairSync('ed25519');
    const ch2 = reg1.initiatePairing({ hostId: 'host_nosess', label: 'No Session Host', transport: 'stdio_loopback', allowedRoots: [root] });
    reg1.completePairing({
      challengeId: ch2.challengeId,
      publicKeyPem: kp2.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      signatureBase64: crypto.sign(null, Buffer.from(ch2.challengePayload, 'utf8'), kp2.privateKey).toString('base64'),
    });
    const noSessEntry = coord1.listHostsWithState().find((h) => h.hostId === 'host_nosess');
    expect(noSessEntry?.hasActiveSession).toBe(false);
    expect(noSessEntry?.connectivity).toBe('disconnected');

    // Submit active operation on host_restart_1
    const submitted = await coord1.submitOperation({
      operationId: 'op_survives_restart',
      orderingScope: 'worktree:restart',
      hostId: 'host_restart_1',
      provider: 'codex',
      worktreePath: wt,
      mutating: true,
      payload: { mode: 'standin-sleep', durationMs: 2500, progressMessage: 'completed-across-restart' },
    });
    expect(submitted.state).toBe('running');

    // Verify ZERO plaintext session/recovery tokens persisted anywhere in SQLite tables!
    const dumpTables = ['outbox', 'outbox_results', 'execution_events', 'host_pairings', 'host_session_tokens', 'execution_hosts']
      .map((t) => JSON.stringify(db1.rawDb.prepare(`SELECT * FROM ${t}`).all()))
      .join('\n');
    expect(dumpTables).not.toContain(capturedSessionToken);
    expect(dumpTables).not.toContain(capturedRecoveryToken);
    expect(dumpTables).not.toContain(pairingKey);

    // Gracefully shut down coordinator 1 and close DB 1 (simulating Lattice Aspect service restart!)
    await coord1.shutdown({ timeoutMs: 500 });
    db1.close();
    openDbs.pop();

    // Wait deterministically for remote child to finish while coordinator is down
    const waitDeadline = Date.now() + 8_000;
    while (Date.now() < waitDeadline) {
      const probe = await inner.queryOperation(ready.endpoint, capturedSessionToken, 'op_survives_restart', 0);
      if (probe.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // Boot fresh coordinator 2 against the SAME SQLite DB!
    const { db: db2 } = openTempDb(dbDir);
    const reg2 = new HeadlessHostRegistry(db2);
    const exec2 = new HeadlessExecutionHost({ registry: reg2 });
    const coord2 = new HeadlessHostCoordinator({ registry: reg2, executionHost: exec2 });

    // Rehydrated op MUST conservatively be 'uncertain_unreachable', and hosts with no active session MUST NOT be 'online'!
    const rehydrated = exec2.getOperation('op_survives_restart');
    expect(rehydrated).toBeDefined();
    expect(rehydrated?.state).toBe('uncertain_unreachable');
    expect(rehydrated?.remoteBootId).toBe(ready.bootId);

    const hostsAfterRestart = coord2.listHostsWithState();
    expect(hostsAfterRestart.find((h) => h.hostId === 'host_restart_1')?.connectivity).toBe('unreachable');
    expect(hostsAfterRestart.find((h) => h.hostId === 'host_nosess')?.connectivity).toBe('disconnected');

    // Blind mutating reassignment on same orderingScope MUST remain blocked after restart!
    const tokNoSess = reg2.issueSessionToken('host_nosess', ['execute', 'artifact'], 300).token;
    expect(() => exec2.submitOperation({
      operationId: 'op_blind_after_restart',
      orderingScope: 'worktree:restart',
      hostId: 'host_nosess',
      sessionToken: tokNoSess,
      fencingEpoch: 1,
      provider: 'codex',
      worktreePath: wt,
      mutating: true,
    })).toThrow(/uncertain_unreachable/i);

    // Re-attach session and run repeated reconnect/replay -> deduplicated monotonic journal, zero duplicates!
    coord2.attachSession('host_restart_1', {
      endpoint: ready.endpoint,
      sessionToken: capturedSessionToken,
      recoveryToken: capturedRecoveryToken,
      bootId: ready.bootId,
    });
    const recon1 = await coord2.reconnectHost('host_restart_1');
    expect(recon1.hostOnline).toBe(true);
    expect(recon1.replayedEventCount).toBeGreaterThanOrEqual(1);
    const opAfter1 = exec2.getOperation('op_survives_restart')!;
    expect(opAfter1.state).toBe('completed');
    const seqs1 = opAfter1.events.map((e) => e.seq);
    expect(seqs1).toEqual([...new Set(seqs1)].sort((a, b) => a - b));

    // Repeated reconnect must be idempotent (0 duplicate events replayed)
    const recon2 = await coord2.reconnectHost('host_restart_1');
    expect(recon2.hostOnline).toBe(true);
    expect(recon2.replayedEventCount).toBe(0);
    expect(exec2.getOperation('op_survives_restart')?.events.map((e) => e.seq)).toEqual(seqs1);
    expect(coord2.listHostsWithState().find((h) => h.hostId === 'host_restart_1')?.connectivity).toBe('online');
  }, 20_000);

  it('normalizes and validates synthetic Windows->Linux and Linux->Windows cross-OS paths without local fs assumptions, rejecting traversal/secrets', () => {
    // Windows coordinator targeting Linux remote host (pure POSIX normalization, NO C:\ prefix corruption!)
    const linuxRoots = validateAllowedRoots(['/srv/lattice-worktrees/'], {
      remotePlatform: 'linux',
      skipLocalFsCheck: true,
      vaultPaths: ['C:\\Dev\\Robin-Context', '/home/robin/vault'],
    });
    expect(linuxRoots).toEqual(['/srv/lattice-worktrees']);

    const okLinux = assertPathWithinAllowedRoots('/srv/lattice-worktrees/wt-01/./src', linuxRoots, {
      remotePlatform: 'linux',
      skipLocalFsCheck: true,
      vaultPaths: ['C:\\Dev\\Robin-Context', '/home/robin/vault'],
      homeDir: '/home/robin',
    });
    expect(okLinux).toBe('/srv/lattice-worktrees/wt-01/src');
    expect(normalizeRemotePath('/srv/lattice-worktrees/wt-01/', 'linux')).toBe('/srv/lattice-worktrees/wt-01');

    // Reject outside root, traversal, Windows backslash path, .git/hooks, .ssh, .env, remote vault!
    const badLinuxPaths: Array<[string, string]> = [
      ['/etc/passwd', 'PATH_OUTSIDE_ALLOWED_ROOTS'],
      ['/srv/lattice-worktrees/../etc/passwd', 'PATH_TRAVERSAL'],
      ['C:\\srv\\lattice-worktrees\\wt-01', 'INVALID_PATH'],
      ['/srv/lattice-worktrees/wt-01/.git/hooks/pre-commit', 'FORBIDDEN_GIT_HOOKS'],
      ['/srv/lattice-worktrees/wt-01/.ssh/id_ed25519', 'FORBIDDEN_SSH_PATH'],
      ['/srv/lattice-worktrees/wt-01/.env', 'FORBIDDEN_SECRET_PATH'],
      ['/home/robin/vault/Private.md', 'FORBIDDEN_VAULT_PATH'],
    ];
    for (const [candidate, expectedCode] of badLinuxPaths) {
      let caught: unknown;
      try {
        assertPathWithinAllowedRoots(candidate, linuxRoots, {
          remotePlatform: 'linux',
          skipLocalFsCheck: true,
          vaultPaths: ['/home/robin/vault'],
          homeDir: '/home/robin',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught, `Expected ${candidate} to throw ${expectedCode}`).toBeInstanceOf(HeadlessHostAllowlistError);
      expect((caught as HeadlessHostAllowlistError).code).toBe(expectedCode);
    }

    // Synthetic Linux->Windows cross-OS validation
    const winRoots = validateAllowedRoots(['D:\\Worktrees\\'], { remotePlatform: 'win32', skipLocalFsCheck: true });
    expect(winRoots).toEqual(['D:\\Worktrees']);
    expect(assertPathWithinAllowedRoots('d:\\worktrees\\repo-a', winRoots, { remotePlatform: 'win32', skipLocalFsCheck: true })).toBe('d:\\worktrees\\repo-a');
    expect(() => assertPathWithinAllowedRoots('/srv/worktrees/repo-a', winRoots, { remotePlatform: 'win32', skipLocalFsCheck: true })).toThrow(HeadlessHostAllowlistError);
    expect(() => assertPathWithinAllowedRoots('D:\\Worktrees\\..\\Secret', winRoots, { remotePlatform: 'win32', skipLocalFsCheck: true })).toThrow(HeadlessHostAllowlistError);
    expect(() => assertPathWithinAllowedRoots('\\\\server\\share\\wt', winRoots, { remotePlatform: 'win32', skipLocalFsCheck: true })).toThrow(HeadlessHostAllowlistError);

    // End-to-end HeadlessHostRegistry + HeadlessExecutionHost with remotePlatform: 'linux'
    const { db } = openTempDb();
    const registry = new HeadlessHostRegistry(db, { allowlistOptions: { vaultPaths: ['C:\\Dev\\Vault'] } });
    const execHost = new HeadlessExecutionHost({ registry, allowlistOptions: { vaultPaths: ['C:\\Dev\\Vault'] } });
    const kp = crypto.generateKeyPairSync('ed25519');
    const chal = registry.initiatePairing({
      hostId: 'host_linux_remote',
      label: 'WSL Linux Host',
      transport: 'ssh_tunnel',
      allowedRoots: ['/srv/lattice-worktrees'],
      remotePlatform: 'linux',
    });
    registry.completePairing({
      challengeId: chal.challengeId,
      publicKeyPem: kp.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      signatureBase64: crypto.sign(null, Buffer.from(chal.challengePayload, 'utf8'), kp.privateKey).toString('base64'),
      capabilities: { platform: 'linux', providers: [] },
    });
    const tok = registry.issueSessionToken('host_linux_remote', ['execute', 'artifact'], 300);
    const op = execHost.submitOperation({
      operationId: 'op_linux_crossos',
      orderingScope: 'worktree:linux-1',
      hostId: 'host_linux_remote',
      sessionToken: tok.token,
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: '/srv/lattice-worktrees/wt-alpha',
    });
    expect(op.worktreePath).toBe('/srv/lattice-worktrees/wt-alpha');
  });

  it('exposes truthful capabilities and supports protected --pairing-key-file flow without CLI argv or ready-JSON secret leaks', async () => {
    const allowedRoot = makeTempDir('lattice-bc2-pkfile-root-');
    const keyDir = makeTempDir('lattice-bc2-pkfile-key-');
    const keyFile = path.join(keyDir, 'one-time-pairing.key');

    // 1. Truthful capabilities (scoped stand-in only, NEVER unsupported real provider execution!)
    const cliCaps = buildCliCapabilities([allowedRoot]);
    expect(cliCaps.providers).toEqual([]);
    expect(cliCaps.supportsRealProviderExecution).toBe(false);
    expect(cliCaps.supportsScopedStandInExecution).toBe(true);
    expect(cliCaps.executionModes).toEqual(['standin-artifact', 'standin-sleep']);

    // 2. resolveOrWritePairingKeyFile unit tests (generate, read, symlink refusal)
    const generated = resolveOrWritePairingKeyFile(keyFile);
    expect(generated.generatedByHost).toBe(true);
    expect(generated.pairingKey).toMatch(/^lhp_[a-f0-9]{48}$/);
    const readBack = resolveOrWritePairingKeyFile(keyFile);
    expect(readBack.generatedByHost).toBe(false);
    expect(readBack.pairingKey).toBe(generated.pairingKey);
    expect(() => resolveOrWritePairingKeyFile(`${keyDir}${path.sep}..${path.sep}escape.key`)).toThrow(/traversal|Invalid/i);

    const parsedArgs = parseHeadlessHostCliArgs([
      'serve',
      '--allowed-root', allowedRoot,
      '--pairing-key-file', keyFile,
      '--max-concurrent-ops', '4',
      '--max-ops-per-minute', '12',
    ]);
    expect(parsedArgs.pairingKeyFile).toBe(keyFile);
    expect(parsedArgs.maxConcurrentOperations).toBe(4);
    expect(parsedArgs.maxOperationsPerMinute).toBe(12);

    // 3. Real standalone bundle `serve --pairing-key-file <new-file>` generates owner-only key file,
    //    NEVER leaks key in stdout/stderr/ready JSON, pairs cleanly, and burns/removes the key file on activation!
    const buildDir = makeTempDir('lattice-bc2-bundle-');
    const built = await buildHeadlessHost({ outDir: buildDir });
    const autoKeyFile = path.join(keyDir, 'auto-generated-pairing.key');
    const stateDir = makeTempDir('lattice-bc2-cli-state-');

    const child = spawn(
      process.execPath,
      [built.bundlePath, 'serve', '--host', '127.0.0.1', '--port', '0', '--allowed-root', allowedRoot, '--pairing-key-file', autoKeyFile, '--state-dir', stateDir],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    const tracked: { child: ChildProcess; identity?: VerifiedTaskProcessIdentity } = { child };
    spawnedChildren.push(tracked);

    let allStdout = '';
    let allStderr = '';
    const ready = await new Promise<{
      endpoint: string;
      bootId: string;
      hostInstanceId: string;
      processIdentity: VerifiedTaskProcessIdentity;
    }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ready JSON. stderr=${allStderr}`)), 15_000);
      child.stderr?.on('data', (c: Buffer) => { allStderr += c.toString('utf8'); });
      child.stdout?.on('data', (c: Buffer) => {
        allStdout += c.toString('utf8');
        const nl = allStdout.indexOf('\n');
        if (nl === -1) return;
        clearTimeout(timer);
        resolve(JSON.parse(allStdout.slice(0, nl).trim()));
      });
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
    tracked.identity = ready.processIdentity;
    expect(ready.bootId).toMatch(/^boot_/);
    expect(ready.hostInstanceId).toMatch(/^inst_/);

    // Key file MUST exist on disk with valid key, and NEVER appear in stdout or stderr!
    expect(fs.existsSync(autoKeyFile)).toBe(true);
    const fileKey = fs.readFileSync(autoKeyFile, 'utf8').trim();
    expect(fileKey).toMatch(/^lhp_[a-f0-9]{48}$/);
    expect(allStdout).not.toContain(fileKey);
    expect(allStderr).not.toContain(fileKey);

    // Capabilities endpoint reports truthful scoped stand-in execution
    const transport = new LoopbackHttpHostTransport();
    const caps = await transport.capabilities(ready.endpoint) as { providers: string[]; supportsRealProviderExecution?: boolean };
    expect(caps.providers).toEqual([]);
    expect(caps.supportsRealProviderExecution).toBe(false);

    // Pair using the file's one-time key -> activates cleanly and auto-burns/removes generated key file!
    const { db } = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const execHost = new HeadlessExecutionHost({ registry });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost: execHost, transport });
    const paired = await coordinator.pairLoopbackHost({
      hostId: 'host_pkfile',
      label: 'Protected Pairing File Host',
      endpoint: ready.endpoint,
      pairingKey: fileKey,
      allowedRoots: [allowedRoot],
    });
    expect(paired.host.status).toBe('paired');
    expect(fs.existsSync(autoKeyFile)).toBe(false);
  }, 30_000);

  it('keeps exactly the requested local forward in OpenSSH effective configuration', () => {
    // -G prints the effective config and exits without opening a connection or reading an identity.
    const binary = process.platform === 'win32'
      ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
      : '/usr/bin/ssh';
    if (!fs.existsSync(binary)) return;
    const args = buildSshLoopbackForwardArgs({
      host: '127.0.0.1', localPort: 49101, remotePort: 49202,
      knownHostsPath: path.join(makeTempDir('lattice-ssh-'), 'known_hosts'),
    });
    const env = buildSanitizedSshEnv({ ...process.env, UNRELATED: 'drop' });
    expect(env.UNRELATED).toBeUndefined();
    const checked = spawnSync(binary, ['-G', ...args], { env, encoding: 'utf8', windowsHide: true, timeout: 5000 });
    expect(checked.status, checked.stderr).toBe(0);
    const forwards = checked.stdout.split(/\r?\n/).filter(line => /^(local|remote|dynamic)forward /i.test(line));
    expect(forwards).toHaveLength(1);
    expect(forwards[0]).toMatch(/^localforward \[?127\.0\.0\.1\]?:49101 \[?127\.0\.0\.1\]?:49202$/i);
  });

  it('builds hardened R13 SSH loopback port-forwarding args, refuses non-loopback/injection, handles faults/drops, and tears down on coordinator.shutdown()', async () => {
    const knownHosts = path.join(makeTempDir('lattice-ssh-kh-'), 'known_hosts');
    const idFile = path.join(path.dirname(knownHosts), 'id_ed25519_test');

    // 1. Exact hardened argv construction (zero shell interpolation, strictly loopback both ends!)
    const args = buildSshLoopbackForwardArgs({
      host: '192.0.2.10',
      user: 'robin',
      sshPort: 2222,
      localPort: 49101,
      remotePort: 49202,
      knownHostsPath: knownHosts,
      identityFile: idFile,
    });
    expect(args.slice(0, 2)).toEqual(['-F', 'none']);
    expect(args).not.toContain('ClearAllForwardings=yes');
    expect(args).toContain('IdentityAgent=none');
    expect(args).toContain('-N');
    expect(args).toContain('-T');
    expect(args).toContain('127.0.0.1:49101:127.0.0.1:49202');
    expect(args).toContain('ExitOnForwardFailure=yes');
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('IdentitiesOnly=yes');
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain(`UserKnownHostsFile=${knownHosts}`);
    expect(args).toContain('ForwardAgent=no');
    expect(args).toContain('ForwardX11=no');
    expect(args).toContain('GatewayPorts=no');
    expect(args.slice(-2)).toEqual(['--', 'robin@192.0.2.10']);

    // 2. Non-loopback bind, option injection, and insecure knownHostsPath MUST be rejected!
    expect(() => buildSshLoopbackForwardArgs({ host: '192.0.2.10', localBindHost: '0.0.0.0', localPort: 49101, remotePort: 49202, knownHostsPath: knownHosts }))
      .toThrow(HeadlessHostTransportError);
    expect(() => buildSshLoopbackForwardArgs({ host: '192.0.2.10', remoteBindHost: '192.168.1.5', localPort: 49101, remotePort: 49202, knownHostsPath: knownHosts }))
      .toThrow(HeadlessHostTransportError);
    expect(() => buildSshLoopbackForwardArgs({ host: '-oProxyCommand=calc', localPort: 49101, remotePort: 49202, knownHostsPath: knownHosts }))
      .toThrow(HeadlessHostTransportError);
    expect(() => buildSshLoopbackForwardArgs({ host: '192.0.2.10', user: '-bad', localPort: 49101, remotePort: 49202, knownHostsPath: knownHosts }))
      .toThrow(HeadlessHostTransportError);
    expect(() => buildSshLoopbackForwardArgs({ host: '192.0.2.10', localPort: 49101, remotePort: 49202, knownHostsPath: '/dev/null' }))
      .toThrow(HeadlessHostTransportError);
    expect(() => buildSshLoopbackForwardArgs({ host: '192.0.2.10', localPort: 49101, remotePort: 49202, knownHostsPath: 'relative/known_hosts' }))
      .toThrow(HeadlessHostTransportError);

    // 3. Deterministic injectable spawner: early exit -> TRANSPORT_UNREACHABLE
    const crashingChild = new FakeSshChild();
    const failTunnel = new SshLoopbackTunnel(
      { host: '192.0.2.10', localPort: 49110, remotePort: 49210, knownHostsPath: knownHosts, sshBinaryPath: '/usr/bin/ssh' },
      {
        spawner: () => {
          queueMicrotask(() => crashingChild.simulateCrash(255, 'Permission denied (publickey).'));
          return crashingChild;
        },
        readinessProbe: async () => false,
        readyTimeoutMs: 500,
        pollIntervalMs: 10,
      },
    );
    await expect(failTunnel.start()).rejects.toMatchObject({ code: 'TRANSPORT_UNREACHABLE' });
    expect(failTunnel.state).toBe('closed');

    // 4. Deterministic injectable spawner: readiness timeout -> TRANSPORT_TIMEOUT + child killed
    const hangingChild = new FakeSshChild();
    const timeoutTunnel = new SshLoopbackTunnel(
      { host: '192.0.2.10', localPort: 49111, remotePort: 49211, knownHostsPath: knownHosts, sshBinaryPath: '/usr/bin/ssh' },
      {
        spawner: () => hangingChild,
        readinessProbe: async () => false,
        readyTimeoutMs: 60,
        pollIntervalMs: 10,
      },
    );
    await expect(timeoutTunnel.start()).rejects.toMatchObject({ code: 'TRANSPORT_TIMEOUT' });
    expect(hangingChild.signals).toContain('SIGTERM');

    // 5. Coordinator wiring: SSH tunnel start -> unexpected drop marks paired host unreachable + op uncertain_unreachable,
    //    and coordinator.shutdown({ timeoutMs }) tears down active SSH tunnels cleanly (with SIGKILL escalation)!
    const root = makeTempDir('lattice-bc2-ssh-coord-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const { db } = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });

    const spawned: Array<{ bin: string; args: readonly string[]; opts: SshSpawnOptions; child: FakeSshChild }> = [];
    const sshManager = new SshLoopbackTunnelManager({
      spawner: (bin, a, opts) => {
        const child = new FakeSshChild();
        spawned.push({ bin, args: a, opts, child });
        return child;
      },
      readinessProbe: async () => true,
      readyTimeoutMs: 500,
      pollIntervalMs: 10,
    });
    const sshTransport = new SshLoopbackHttpHostTransport({ tunnelManager: sshManager });
    expect(sshTransport.transportKind).toBe('ssh_tunnel');

    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport: sshTransport });

    const kp = crypto.generateKeyPairSync('ed25519');
    const chal = registry.initiatePairing({ hostId: 'host_ssh_1', label: 'SSH Host', transport: 'ssh_tunnel', allowedRoots: [root] });
    registry.completePairing({
      challengeId: chal.challengeId,
      publicKeyPem: kp.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      signatureBase64: crypto.sign(null, Buffer.from(chal.challengePayload, 'utf8'), kp.privateKey).toString('base64'),
    });
    const tok = registry.issueSessionToken('host_ssh_1', ['execute', 'artifact'], 300);
    executionHost.submitOperation({
      operationId: 'op_over_ssh',
      orderingScope: 'worktree:ssh',
      hostId: 'host_ssh_1',
      sessionToken: tok.token,
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: wt,
    });

    const tun1 = await coordinator.openSshTunnel('host_ssh_1', {
      host: '192.0.2.20',
      user: 'robin',
      localPort: 49120,
      remotePort: 49220,
      knownHostsPath: knownHosts,
      sshBinaryPath: '/usr/bin/ssh',
    });
    expect(tun1.state).toBe('open');
    expect(tun1.localEndpoint).toBe('http://127.0.0.1:49120');
    expect(spawned[0]!.opts.shell).toBe(false);
    expect(spawned[0]!.opts.windowsHide).toBe(true);

    // Unexpected tunnel crash -> automatically marks host unreachable and active op uncertain_unreachable!
    spawned[0]!.child.simulateCrash(255, 'Broken pipe');
    expect(executionHost.isHostUnreachable('host_ssh_1')).toBe(true);
    expect(executionHost.getOperation('op_over_ssh')?.state).toBe('uncertain_unreachable');

    // Open a second tunnel whose mock SSH ignores SIGTERM -> coordinator.shutdown({ timeoutMs: 80 }) escalates to SIGKILL!
    const tun2 = await coordinator.openSshTunnel('host_ssh_2', {
      host: '192.0.2.21',
      localPort: 49121,
      remotePort: 49221,
      knownHostsPath: knownHosts,
      sshBinaryPath: '/usr/bin/ssh',
    });
    expect(tun2.state).toBe('open');
    spawned[1]!.child.ignoreSigterm = true;

    const shutdownRes = await coordinator.shutdown({ timeoutMs: 80 });
    expect(shutdownRes.closedTunnels).toBe(2);
    expect(shutdownRes.allTunnelsStopped).toBe(true);
    expect(spawned[1]!.child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(tun2.state).toBe('closed');
  }, 20_000);
});
