import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildHeadlessHost, verifyBuiltHeadlessHost } from '../../scripts/build-headless-host.mjs';
import { LatticeDb } from '../db/lattice-db.js';
import {
  assertAllowedTaskEnv,
  assertNoAmbientSecretForwarding,
  buildSanitizedHeadlessChildEnv,
  captureTaskProcessIdentity,
  HEADLESS_HOST_BASE_ENV_ALLOWLIST,
  HeadlessExecutionHost,
  HeadlessExecutionHostError,
  HeadlessHostAllowlistError,
  HeadlessHostCoordinator,
  HeadlessHostLoopbackServer,
  HeadlessHostRegistry,
  HeadlessHostTransportError,
  isTaskPidAlive,
  LoopbackHttpHostTransport,
  terminateVerifiedTaskProcess,
  verifyTaskProcessIdentity,
  type HeadlessHostTransportClient,
  type TaskProcessInspector,
  type VerifiedTaskProcessIdentity,
} from './index.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];
const openServers: HeadlessHostLoopbackServer[] = [];
const trackedChildren: Array<{ child: ChildProcess; identity?: VerifiedTaskProcessIdentity }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openTempDb(): LatticeDb {
  const dir = makeTempDir('lattice-s8-hardening-db-');
  const db = LatticeDb.open(dir);
  openDbs.push(db);
  return db;
}

/**
 * Partitionable transport fixture wrapping `LoopbackHttpHostTransport` to exercise
 * real transport-level network partitions and tampered artifact payloads on loopback.
 */
class FixturePartitionTransport implements HeadlessHostTransportClient {
  readonly transportKind = 'stdio_loopback' as const;
  private readonly inner: LoopbackHttpHostTransport;
  partitioned = false;
  tamperArtifactBytes = false;
  tamperArtifactWithMatchingSpecDigest = false;
  lastActivatedToken: string | undefined;

  constructor(inner = new LoopbackHttpHostTransport()) {
    this.inner = inner;
  }

  private assertConnected(): void {
    if (this.partitioned) {
      throw new HeadlessHostTransportError('TRANSPORT_UNREACHABLE', 'Simulated loopback network partition active.');
    }
  }

  health(endpoint: string) {
    this.assertConnected();
    return this.inner.health(endpoint);
  }

  capabilities(endpoint: string) {
    this.assertConnected();
    return this.inner.capabilities(endpoint);
  }

  requestPairingChallenge(endpoint: string, req: Parameters<HeadlessHostTransportClient['requestPairingChallenge']>[1]) {
    this.assertConnected();
    return this.inner.requestPairingChallenge(endpoint, req);
  }

  activatePairing(endpoint: string, req: Parameters<HeadlessHostTransportClient['activatePairing']>[1]) {
    this.assertConnected();
    this.lastActivatedToken = req.sessionToken;
    return this.inner.activatePairing(endpoint, req);
  }

  rotateEpoch(endpoint: string, sessionToken: string, req: Parameters<HeadlessHostTransportClient['rotateEpoch']>[2]) {
    this.assertConnected();
    this.lastActivatedToken = req.newSessionToken;
    return this.inner.rotateEpoch(endpoint, sessionToken, req);
  }

  submitOperation(endpoint: string, sessionToken: string, req: Parameters<HeadlessHostTransportClient['submitOperation']>[2]) {
    this.assertConnected();
    return this.inner.submitOperation(endpoint, sessionToken, req);
  }

  queryOperation(endpoint: string, sessionToken: string, operationId: string, afterSeq: number) {
    this.assertConnected();
    return this.inner.queryOperation(endpoint, sessionToken, operationId, afterSeq);
  }

  async pullArtifact(endpoint: string, sessionToken: string, operationId: string, artifactId: string) {
    this.assertConnected();
    const res = await this.inner.pullArtifact(endpoint, sessionToken, operationId, artifactId);
    if (!this.tamperArtifactBytes && !this.tamperArtifactWithMatchingSpecDigest) return res;
    const raw = Buffer.from(res.contentBase64, 'base64');
    if (raw.byteLength > 0) {
      raw[0] = (raw[0]! ^ 0xff) & 0xff;
    }
    if (this.tamperArtifactWithMatchingSpecDigest) {
      const forgedSha = crypto.createHash('sha256').update(raw).digest('hex');
      return {
        spec: { ...res.spec, sha256: forgedSha, sizeBytes: raw.byteLength },
        contentBase64: raw.toString('base64'),
      };
    }
    return { ...res, contentBase64: raw.toString('base64') };
  }

  stopOperation(endpoint: string, sessionToken: string, operationId: string, reason?: string) {
    this.assertConnected();
    return this.inner.stopOperation(endpoint, sessionToken, operationId, reason);
  }

  revokeHost(endpoint: string, sessionToken: string, reason: string) {
    this.assertConnected();
    return this.inner.revokeHost(endpoint, sessionToken, reason);
  }
}

afterEach(async () => {
  while (trackedChildren.length > 0) {
    const entry = trackedChildren.pop()!;
    if (entry.child.exitCode === null && !entry.child.killed) {
      const id = entry.identity
        ?? (typeof entry.child.pid === 'number' ? captureTaskProcessIdentity(entry.child.pid, undefined, process.execPath) : undefined);
      if (id?.verified) {
        await terminateVerifiedTaskProcess(id, { graceMs: 3000 }).catch(() => undefined);
      }
    }
  }
  while (openServers.length > 0) {
    try { await openServers.pop()!.close(); } catch {}
  }
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('Stage 8 WP-6 Hardening (Orion §19 env allowlist, §8 Amendment 10 PID+creationTime, standalone build, Must-Hold 1-5 proofs)', () => {
  it('Orion §19: refuses NODE_OPTIONS, NODE_EXTRA_CA_CERTS, LD_PRELOAD, DYLD_INSERT_LIBRARIES, ELECTRON_RUN_AS_NODE, API keys/tokens, AGENTIC_OS_*, LATTICE_*_TOKEN, and arbitrary unlisted env vars', () => {
    const forbiddenCases: ReadonlyArray<readonly [string, string]> = [
      ['NODE_OPTIONS', '--require=/tmp/pwn.js'],
      ['NODE_EXTRA_CA_CERTS', '/tmp/rogue-ca.pem'],
      ['LD_PRELOAD', '/tmp/inject.so'],
      ['DYLD_INSERT_LIBRARIES', '/tmp/inject.dylib'],
      ['ELECTRON_RUN_AS_NODE', '1'],
      ['ANTHROPIC_API_KEY', 'sk-ant-test-red'],
      ['OPENAI_API_KEY', 'sk-openai-test-red'],
      ['GEMINI_API_KEY', 'AIza-test-red'],
      ['AWS_SECRET_ACCESS_KEY', 'aws-secret-test-red'],
      ['AGENTIC_OS_VAULT', '/tmp/vault'],
      ['AGENTIC_OS_CUSTOM_FLAG', '1'],
      ['LATTICE_HOST_TOKEN', 'lht_fake'],
      ['LATTICE_CUSTOM_TOKEN', 'tok_fake'],
      ['ARBITRARY_CALLER_VAR', 'unexpected'],
      ['PYTHONSTARTUP', '/tmp/pwn.py'],
      ['BASH_ENV', '/tmp/pwn.sh'],
    ];

    for (const [key, value] of forbiddenCases) {
      expect(
        () => assertNoAmbientSecretForwarding({ env: { [key]: value } }),
        `Expected env key "${key}" to be refused by strict explicit allowlist`,
      ).toThrow(HeadlessHostAllowlistError);
      expect(
        () => assertAllowedTaskEnv({ [key]: value }),
        `Expected task env key "${key}" to be refused by strict task env allowlist`,
      ).toThrow(HeadlessHostAllowlistError);
    }

    // Caller task env MUST NOT override OS executable/system resolution keys either
    for (const osKey of ['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
      expect(
        () => assertAllowedTaskEnv({ [osKey]: '/tmp/override' }),
        `Expected caller task override "${osKey}" to be refused`,
      ).toThrow(HeadlessHostAllowlistError);
    }

    // Strictly scoped task-safe vars ARE permitted
    expect(assertAllowedTaskEnv({ LANG: 'en_US.UTF-8', TZ: 'UTC', NO_COLOR: '1', NODE_ENV: 'test' })).toEqual({
      LANG: 'en_US.UTF-8',
      TZ: 'UTC',
      NO_COLOR: '1',
      NODE_ENV: 'test',
    });

    // buildSanitizedHeadlessChildEnv inherits ONLY the 14 base allowlist vars and strips every unlisted host & caller key
    const dirtyBaseEnv: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      windir: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Temp',
      HOME: '/home/you',
      USERPROFILE: 'C:\\Users\\you',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TERM: 'xterm-256color',
      TZ: 'UTC',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      // Dangerous / secret / unlisted host env vars MUST ALL BE STRIPPED:
      NODE_OPTIONS: '--require=/tmp/pwn.js',
      NODE_EXTRA_CA_CERTS: '/tmp/mitm.pem',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      ELECTRON_RUN_AS_NODE: '1',
      ANTHROPIC_API_KEY: 'sk-ant-host-secret',
      OPENAI_API_KEY: 'sk-openai-host-secret',
      GEMINI_API_KEY: 'AIza-host-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-host-secret',
      AGENTIC_OS_PAGE_KEY: 'secret-page-key',
      LATTICE_TEST_PAIRING_KEY: 'lhp_secret_pairing',
      LATTICE_RUNTIME_TOKEN: 'lht_secret_token',
      ARBITRARY_HOST_VAR: 'should-not-leak',
    };

    const dirtyCallerExtra: Record<string, string> = {
      PATH: '/tmp/attacker-bin',
      COMSPEC: '/tmp/evil.cmd',
      NODE_OPTIONS: '--inspect=0.0.0.0:9229',
      LD_PRELOAD: '/tmp/caller.so',
      ANTHROPIC_API_KEY: 'sk-ant-caller',
      ARBITRARY_CALLER_VAR: 'nope',
      TZ: 'America/New_York',
      CI: 'true',
    };

    const sanitized = buildSanitizedHeadlessChildEnv(dirtyCallerExtra, dirtyBaseEnv);
    const upperKeys = new Set(Object.keys(sanitized).map((k) => k.toUpperCase()));
    for (const k of HEADLESS_HOST_BASE_ENV_ALLOWLIST) {
      expect(upperKeys.has(k), `Expected base allowlisted key ${k} to be present`).toBe(true);
    }
    expect(sanitized.Path).toBe('C:\\Windows\\System32'); // Caller PATH could NOT hijack host Path!
    expect(sanitized.ComSpec).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(sanitized.TZ).toBe('America/New_York'); // Safe caller override applied
    expect(sanitized.CI).toBe('true');

    for (const stripped of [
      'NODE_OPTIONS',
      'NODE_EXTRA_CA_CERTS',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'ELECTRON_RUN_AS_NODE',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'AGENTIC_OS_PAGE_KEY',
      'LATTICE_TEST_PAIRING_KEY',
      'LATTICE_RUNTIME_TOKEN',
      'ARBITRARY_HOST_VAR',
      'ARBITRARY_CALLER_VAR',
    ]) {
      expect(sanitized[stripped], `Expected ${stripped} to be stripped from child env`).toBeUndefined();
    }
  });

  it('Orion §19: HeadlessHostLoopbackServer refuses unlisted/dangerous env vars on POST /v1/operations with HTTP 403 (both via coordinator and direct HTTP)', async () => {
    const root = makeTempDir('lattice-s8-env-root-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const server = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey });
    openServers.push(server);
    const ready = await server.start();

    const transport = new FixturePartitionTransport();
    const db = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport });

    await coordinator.pairLoopbackHost({
      hostId: 'host_env_chk',
      label: 'Env Check Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    });

    await expect(coordinator.submitOperation({
      operationId: 'op_node_opts',
      orderingScope: 'worktree:wt',
      hostId: 'host_env_chk',
      provider: 'claude',
      worktreePath: wt,
      env: { NODE_OPTIONS: '--max-old-space-size=128' },
    })).rejects.toThrow(HeadlessHostAllowlistError);

    await expect(coordinator.submitOperation({
      operationId: 'op_arbitrary_env',
      orderingScope: 'worktree:wt',
      hostId: 'host_env_chk',
      provider: 'claude',
      worktreePath: wt,
      env: { ARBITRARY_CALLER_VAR: 'nope' },
    })).rejects.toThrow(HeadlessHostAllowlistError);

    // Direct HTTP defense-in-depth on lattice-host itself (bypassing coordinator)
    const token = transport.lastActivatedToken!;
    for (const badEnv of [
      { NODE_OPTIONS: '--require=/tmp/pwn.js' },
      { LD_PRELOAD: '/tmp/pwn.so' },
      { DYLD_INSERT_LIBRARIES: '/tmp/pwn.dylib' },
      { ELECTRON_RUN_AS_NODE: '1' },
      { GEMINI_API_KEY: 'AIza-secret' },
      { AGENTIC_OS_FOO: 'bar' },
      { LATTICE_ANY_TOKEN: 'tok' },
      { PATH: '/tmp/hijack' },
      { ARBITRARY_DIRECT_KEY: '1' },
    ]) {
      let caught: unknown;
      try {
        await transport.submitOperation(ready.endpoint, token, {
          operationId: `op_direct_${Object.keys(badEnv)[0]}`,
          orderingScope: 'worktree:wt',
          hostId: 'host_env_chk',
          fencingEpoch: 1,
          provider: 'claude',
          worktreePath: wt,
          env: badEnv,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HeadlessHostTransportError);
      expect((caught as HeadlessHostTransportError).statusCode).toBe(403);
    }

    // Safe task-scoped env succeeds
    const safeOp = await coordinator.submitOperation({
      operationId: 'op_safe_env_ok',
      orderingScope: 'worktree:wt',
      hostId: 'host_env_chk',
      provider: 'claude',
      worktreePath: wt,
      env: { NO_COLOR: '1', TZ: 'UTC' },
      payload: { mode: 'standin-artifact', artifactRelativePath: 'out/env-ok.txt', artifactContent: 'ok' },
    });
    expect(safeOp.operationId).toBe('op_safe_env_ok');
  });

  it('§8 Amendment 10: verifies PID + creationTime + executable across spawn, inspect, custody, and Stop/kill; refuses invalid PIDs, executable mismatch, and PID reuse', async () => {
    let alive = true;
    let currentStart = '2026-12-07T01:00:00.0000000Z';
    let currentExe = process.execPath;
    const signaledPids: number[] = [];

    const mockInspector: TaskProcessInspector = {
      isPidAlive: () => alive,
      readCreationTime: () => currentStart,
      readExecutable: () => currentExe,
      sendSignal: (pid) => {
        signaledPids.push(pid);
        alive = false;
      },
    };

    // Invalid PIDs fail closed
    expect(captureTaskProcessIdentity(0, mockInspector).verified).toBe(false);
    expect(captureTaskProcessIdentity(-7, mockInspector).verified).toBe(false);

    // Executable mismatch on same PID + same creationTime MUST be treated as pid_reused (refuse to signal!)
    const id = captureTaskProcessIdentity(55123, mockInspector);
    expect(id.verified).toBe(true);
    expect(id.executable).toBe(process.execPath);
    expect(verifyTaskProcessIdentity(id, mockInspector)).toBe('alive_verified');

    currentExe = path.join(path.dirname(process.execPath), 'different-process.exe');
    expect(verifyTaskProcessIdentity(id, mockInspector)).toBe('pid_reused');
    const exeMismatchStop = await terminateVerifiedTaskProcess(id, { inspector: mockInspector, graceMs: 50 });
    expect(exeMismatchStop).toEqual({ terminated: false, identityVerified: false, reason: 'pid_reused' });
    expect(signaledPids).toEqual([]);

    // Real OS process identity check on current Node process
    const selfReal = captureTaskProcessIdentity(process.pid);
    expect(selfReal.verified).toBe(true);
    expect(selfReal.creationTime.length).toBeGreaterThan(0);
    expect(verifyTaskProcessIdentity(selfReal)).toBe('alive_verified');

    // Live HeadlessHostLoopbackServer ready, health, operation custody, and PID-reuse refusal on Stop
    currentExe = process.execPath;
    const root = makeTempDir('lattice-s8-pid-root-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const server = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      processInspector: mockInspector,
    });
    openServers.push(server);
    const ready = await server.start();

    expect(ready.processIdentity.pid).toBe(process.pid);
    expect(ready.processIdentity.creationTime).toBe('2026-12-07T01:00:00.0000000Z');
    expect(ready.processIdentity.verified).toBe(true);

    const transport = new FixturePartitionTransport();
    const health = await transport.health(ready.endpoint);
    expect(health.processIdentity?.pid).toBe(process.pid);
    expect(health.processIdentity?.verified).toBe(true);

    const db = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport });

    await coordinator.pairLoopbackHost({
      hostId: 'host_pid_chk',
      label: 'PID Custody Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
    });

    await coordinator.submitOperation({
      operationId: 'op_pid_reuse_stop',
      orderingScope: 'worktree:wt',
      hostId: 'host_pid_chk',
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });

    const token = transport.lastActivatedToken!;
    const queried = await transport.queryOperation(ready.endpoint, token, 'op_pid_reuse_stop', 0);
    expect(queried.processIdentity?.verified).toBe(true);
    expect(queried.processIdentity?.creationTime).toBe('2026-12-07T01:00:00.0000000Z');
    expect(server.inspectOperationProcess('op_pid_reuse_stop')).toBe('alive_verified');

    // Simulate OS PID reuse before Stop -> MUST refuse to signal!
    currentStart = '2026-12-07T01:59:59.0000000Z';
    expect(server.inspectOperationProcess('op_pid_reuse_stop')).toBe('pid_reused');
    const reusedStop = await coordinator.stopOperation('op_pid_reuse_stop', 'Stop during PID reuse');
    expect(reusedStop.stopped).toBe(false);
    expect(reusedStop.identityVerified).toBe(false);
    expect(reusedStop.reason).toBe('pid_reused');
    expect(signaledPids).toEqual([]);

    // Restore matching creationTime and terminate cleanly with real signal (observing real OS exit via isTaskPidAlive)
    currentStart = '2026-12-07T01:00:00.0000000Z';
    const realSignalInspector: TaskProcessInspector = {
      isPidAlive: isTaskPidAlive,
      readCreationTime: () => currentStart,
      readExecutable: () => currentExe,
      sendSignal: (pid, sig) => {
        process.kill(pid, sig);
      },
    };
    const verifiedKill = await terminateVerifiedTaskProcess(queried.processIdentity!, { inspector: realSignalInspector, graceMs: 1500 });
    expect(verifiedKill.terminated).toBe(true);
    expect(verifiedKill.identityVerified).toBe(true);
    expect(isTaskPidAlive(queried.processIdentity!.pid)).toBe(false);
  }, 30_000);

  it('Standalone zero-Electron build manifest asserts standaloneZeroDeps/zero external imports, fails closed on electron entry, and starts cleanly in isolated temp dir', async () => {
    const outDir = makeTempDir('lattice-s8-build-meta-');
    const result = await buildHeadlessHost({ outDir });
    expect(result.manifest.standaloneZeroDeps).toBe(true);
    expect(result.manifest.externalImports).toEqual([]);
    expect(result.manifest.electronImports).toBe(0);
    expect(result.manifest.nodeBuiltins.length).toBeGreaterThan(0);

    // Verify standalone execution in temp dir with ZERO node_modules
    const allowedRoot = makeTempDir('lattice-s8-standalone-root-');
    const caps = await verifyBuiltHeadlessHost(result.bundlePath, { cwd: outDir, allowedRoots: [allowedRoot] });
    expect(caps.protocolVersion).toBe(1);
    expect(caps.providers).not.toContain('cursor');

    // Start standalone bundle in serve mode from isolated temp dir and check ready JSON + processIdentity
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const child = spawn(
      process.execPath,
      [result.bundlePath, 'serve', '--host', '127.0.0.1', '--port', '0', '--allowed-root', allowedRoot, '--pairing-key-env', 'LATTICE_STANDALONE_KEY'],
      {
        cwd: outDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          LATTICE_STANDALONE_KEY: pairingKey,
        },
      },
    );
    const tracked: { child: ChildProcess; identity?: VerifiedTaskProcessIdentity } = { child };
    trackedChildren.push(tracked);

    const ready = await new Promise<{ endpoint: string; processIdentity: VerifiedTaskProcessIdentity }>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for standalone serve ready line')), 15_000);
      child.stdout?.on('data', (c: Buffer) => {
        buf += c.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        clearTimeout(timer);
        const parsed = JSON.parse(buf.slice(0, nl).trim()) as { endpoint: string; processIdentity: VerifiedTaskProcessIdentity };
        resolve(parsed);
      });
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
    });

    tracked.identity = ready.processIdentity;
    expect(ready.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(ready.processIdentity.pid).toBe(child.pid);
    expect(ready.processIdentity.verified).toBe(true);
    expect(verifyTaskProcessIdentity(ready.processIdentity)).toBe('alive_verified');

    // Negative build test: entry importing electron MUST fail closed and emit NO bundle
    const badEntryDir = makeTempDir('lattice-s8-bad-entry-');
    const badEntry = path.join(badEntryDir, 'bad-electron-entry.ts');
    const badOut = makeTempDir('lattice-s8-bad-out-');
    fs.writeFileSync(badEntry, `import { app } from '${'elec' + 'tron'}';\nconsole.log(app);\n`, 'utf8');
    await expect(buildHeadlessHost({ entryPoint: badEntry, outDir: badOut })).rejects.toThrow(/Electron/i);
    expect(fs.existsSync(path.join(badOut, 'lattice-host.mjs'))).toBe(false);
  }, 30_000);

  it('Must-Hold 1-5 loopback partition fixture: transport drop -> uncertain_unreachable -> refuse blind mutating reassign -> reconnect replay -> stale/future epoch refusal -> tampered artifact rejection -> active-op revoke', async () => {
    const baseDir = makeTempDir('lattice-s8-mh-');
    const rootA = path.join(baseDir, 'root-a');
    const wtA = path.join(rootA, 'wt-a');
    const rootB = path.join(baseDir, 'root-b');
    const wtB = path.join(rootB, 'wt-b');
    const vaultDir = path.join(baseDir, 'vault');
    fs.mkdirSync(wtA, { recursive: true });
    fs.mkdirSync(wtB, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const keyA = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const keyB = `lhp_${crypto.randomBytes(16).toString('hex')}`;
    const serverA = new HeadlessHostLoopbackServer({ allowedRoots: [rootA], pairingKey: keyA, allowlistOptions: { vaultPaths: [vaultDir] } });
    const serverB = new HeadlessHostLoopbackServer({ allowedRoots: [rootB], pairingKey: keyB, allowlistOptions: { vaultPaths: [vaultDir] } });
    openServers.push(serverA, serverB);
    const readyA = await serverA.start();
    const readyB = await serverB.start();

    const transport = new FixturePartitionTransport();
    const db = openTempDb();
    const registry = new HeadlessHostRegistry(db, { allowlistOptions: { vaultPaths: [vaultDir] } });
    const executionHost = new HeadlessExecutionHost({ registry, allowlistOptions: { vaultPaths: [vaultDir] } });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport });

    await coordinator.pairLoopbackHost({ hostId: 'host_part_a', label: 'Partition Host A', endpoint: readyA.endpoint, pairingKey: keyA, allowedRoots: [rootA] });
    const tokenAEpoch1 = transport.lastActivatedToken!;
    await coordinator.pairLoopbackHost({ hostId: 'host_part_b', label: 'Partition Host B', endpoint: readyB.endpoint, pairingKey: keyB, allowedRoots: [rootB] });

    // Submit mutating op on Host A, then drop network transport mid-task
    await coordinator.submitOperation({
      operationId: 'op_partition_1',
      orderingScope: 'worktree:shared-partition',
      hostId: 'host_part_a',
      provider: 'codex',
      worktreePath: wtA,
      mutating: true,
      payload: { mode: 'standin-sleep', durationMs: 4500, progressMessage: 'working-under-partition' },
    });

    transport.partitioned = true;
    const syncedUnderPartition = await coordinator.syncOperation('op_partition_1');
    expect(syncedUnderPartition.state).toBe('uncertain_unreachable');

    // Blind mutating reassignment to healthy Host B on same orderingScope MUST be refused
    await expect(coordinator.submitOperation({
      operationId: 'op_blind_reassignment',
      orderingScope: 'worktree:shared-partition',
      hostId: 'host_part_b',
      provider: 'codex',
      worktreePath: wtB,
      mutating: true,
    })).rejects.toMatchObject({ code: 'HOST_UNCERTAIN_UNREACHABLE' });

    // Wait deterministically for remote child on Host A to finish during partition (bypassing partitioned coordinator transport), then heal and replay journal
    const directProbe = new LoopbackHttpHostTransport();
    const waitDeadline = Date.now() + 15_000;
    let remoteCompleted = false;
    while (Date.now() < waitDeadline) {
      const remoteStatus = await directProbe.queryOperation(readyA.endpoint, tokenAEpoch1, 'op_partition_1', 0);
      if (remoteStatus.status === 'completed') {
        remoteCompleted = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(remoteCompleted).toBe(true);
    transport.partitioned = false;
    const recon = await coordinator.reconnectHost('host_part_a');
    expect(recon.hostOnline).toBe(true);
    expect(recon.replayedEventCount).toBeGreaterThanOrEqual(2);
    const opAfterReplay = executionHost.getOperation('op_partition_1')!;
    expect(opAfterReplay.state).toBe('completed');
    expect(opAfterReplay.events.map((e) => e.seq)).toEqual(
      [...new Set(opAfterReplay.events.map((e) => e.seq))].sort((a, b) => a - b),
    );

    // Bump epoch -> direct remote host refuses old token (403), stale epoch (409), and future epoch (409)
    const bumped = await coordinator.bumpFencingEpoch('host_part_a');
    expect(bumped.fencingEpoch).toBe(2);
    const tokenAEpoch2 = transport.lastActivatedToken!;

    await expect(transport.submitOperation(readyA.endpoint, tokenAEpoch1, {
      operationId: 'op_old_tok',
      orderingScope: 'worktree:a',
      hostId: 'host_part_a',
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: wtA,
    })).rejects.toMatchObject({ statusCode: 403 });

    await expect(transport.submitOperation(readyA.endpoint, tokenAEpoch2, {
      operationId: 'op_stale_ep',
      orderingScope: 'worktree:a',
      hostId: 'host_part_a',
      fencingEpoch: 1,
      provider: 'claude',
      worktreePath: wtA,
    })).rejects.toMatchObject({ statusCode: 409, remoteCode: 'STALE_FENCING_EPOCH' });

    await expect(transport.submitOperation(readyA.endpoint, tokenAEpoch2, {
      operationId: 'op_future_ep',
      orderingScope: 'worktree:a',
      hostId: 'host_part_a',
      fencingEpoch: 99,
      provider: 'claude',
      worktreePath: wtA,
    })).rejects.toMatchObject({ statusCode: 409, remoteCode: 'FENCING_EPOCH_MISMATCH' });

    // Tampered artifact over loopback transport MUST be rejected with ARTIFACT_DIGEST_MISMATCH
    // (both raw byte tamper AND forged spec.sha256 swap under original sha256:... artifactId)
    await coordinator.submitOperation({
      operationId: 'op_art_tamper',
      orderingScope: 'worktree:art',
      hostId: 'host_part_a',
      provider: 'claude',
      worktreePath: wtA,
      payload: { mode: 'standin-artifact', artifactRelativePath: 'reports/check.txt', artifactContent: 'genuine-payload' },
    });
    for (let i = 0; i < 40; i++) {
      const s = await coordinator.syncOperation('op_art_tamper');
      if (s.state === 'completed') break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // Rejected artifactRelativePath MUST NOT leave a ghost 'running' operation on lattice-host
    await expect(transport.submitOperation(readyA.endpoint, tokenAEpoch2, {
      operationId: 'op_ghost_check',
      orderingScope: 'worktree:a',
      hostId: 'host_part_a',
      fencingEpoch: 2,
      provider: 'claude',
      worktreePath: wtA,
      payload: { mode: 'standin-artifact', artifactRelativePath: '../escape.txt', artifactContent: 'bad' },
    })).rejects.toMatchObject({ statusCode: 403 });
    const afterRejectedOp = await transport.queryOperation(readyA.endpoint, tokenAEpoch2, 'op_ghost_check', 0);
    expect(afterRejectedOp.status).toBe('not_received');

    transport.tamperArtifactBytes = true;
    await expect(coordinator.pullOperationArtifacts('op_art_tamper')).rejects.toThrow(HeadlessExecutionHostError);
    await expect(coordinator.pullOperationArtifacts('op_art_tamper')).rejects.toMatchObject({ code: 'ARTIFACT_DIGEST_MISMATCH' });
    transport.tamperArtifactBytes = false;

    // Self-consistent tampered bytes + forged pulled.spec.sha256 MUST ALSO be refused (spec pinning + sha256: artifactId check)
    transport.tamperArtifactWithMatchingSpecDigest = true;
    await expect(coordinator.pullOperationArtifacts('op_art_tamper')).rejects.toMatchObject({ code: 'ARTIFACT_DIGEST_MISMATCH' });
    transport.tamperArtifactWithMatchingSpecDigest = false;

    const forgedBytes = Buffer.from('forged-bytes', 'utf8');
    const forgedSha = crypto.createHash('sha256').update(forgedBytes).digest('hex');
    const otherSha = crypto.createHash('sha256').update('original-bytes', 'utf8').digest('hex');
    expect(() => executionHost.verifyAndStoreArtifact({
      spec: {
        artifactId: `sha256:${otherSha}`,
        relativePath: 'reports/forged.txt',
        sha256: forgedSha,
        sizeBytes: forgedBytes.byteLength,
        mediaType: 'text/plain',
      },
      bytes: forgedBytes,
    })).toThrow(/does not match computed SHA-256/);
    expect(db.rawDb.prepare('SELECT COUNT(*) AS cnt FROM artifacts').get()).toEqual({ cnt: 0 });

    // Genuine untampered pull succeeds and stores verified SHA-256 artifact
    const pulled = await coordinator.pullOperationArtifacts('op_art_tamper');
    expect(pulled).toHaveLength(1);
    expect(pulled[0]!.sha256).toBe(crypto.createHash('sha256').update('genuine-payload', 'utf8').digest('hex'));

    // Immediate revocation while active operation runs stops it on both remote & coordinator
    await coordinator.submitOperation({
      operationId: 'op_active_before_revoke',
      orderingScope: 'worktree:wt',
      hostId: 'host_part_a',
      provider: 'claude',
      worktreePath: wtA,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });

    const rev = await coordinator.revokeHost('host_part_a', 'Owner unpaired host');
    expect(rev.remoteNotified).toBe(true);
    expect(executionHost.getOperation('op_active_before_revoke')?.state).toBe('stopped');

    // Immediate revocation while remote host is unreachable conservatively marks active op uncertain_unreachable
    await coordinator.submitOperation({
      operationId: 'op_unreachable_revoke',
      orderingScope: 'worktree:wt-b',
      hostId: 'host_part_b',
      provider: 'claude',
      worktreePath: wtB,
      payload: { mode: 'standin-sleep', durationMs: 30_000 },
    });
    transport.partitioned = true;
    const revB = await coordinator.revokeHost('host_part_b', 'Emergency unpair during outage');
    expect(revB.remoteNotified).toBe(false);
    expect(executionHost.getOperation('op_unreachable_revoke')?.state).toBe('uncertain_unreachable');
    transport.partitioned = false;
  }, 60_000);
});
