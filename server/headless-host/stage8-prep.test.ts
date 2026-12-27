import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildHeadlessHost } from '../../scripts/build-headless-host.mjs';
import { checkHostImports, extractModuleSpecifiers } from '../../scripts/check-host-imports.mjs';
import { createContext, PAGE_ONLY, READ_PAGE_ONLY } from '../app.js';
import { call, createApp, NO_PAGE_KEY, testApp } from '../__tests__/helpers.js';
import {
  assertLoopbackEndpointUrl,
  captureTaskProcessIdentity,
  LoopbackHttpHostTransport,
  parseHeadlessHostCliArgs,
  terminateVerifiedTaskProcess,
  verifyTaskProcessIdentity,
  type TaskProcessInspector,
  type VerifiedTaskProcessIdentity,
} from './index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ORIGIN = 'http://127.0.0.1:4871';

const tempDirs: string[] = [];
const spawnedChildren: Array<{ child: ChildProcess; identity?: VerifiedTaskProcessIdentity }> = [];
const cleanups: Array<() => Promise<unknown>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface StartedLoopbackHost {
  readonly child: ChildProcess;
  readonly endpoint: string;
  readonly port: number;
  readonly keyFingerprint: string;
  readonly pairingKey: string;
  readonly processIdentity: VerifiedTaskProcessIdentity;
}

async function startBuiltLoopbackHost(
  bundlePath: string,
  opts: {
    readonly allowedRoots: readonly string[];
    readonly pairingKey: string;
    readonly vaultPaths?: readonly string[];
  },
): Promise<StartedLoopbackHost> {
  const args = [bundlePath, 'serve', '--host', '127.0.0.1', '--port', '0', '--pairing-key-env', 'LATTICE_TEST_PAIRING_KEY'];
  for (const root of opts.allowedRoots) {
    args.push('--allowed-root', root);
  }
  for (const vp of opts.vaultPaths ?? []) {
    args.push('--vault-path', vp);
  }

  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      LATTICE_TEST_PAIRING_KEY: opts.pairingKey,
    },
  });
  const tracked: { child: ChildProcess; identity?: VerifiedTaskProcessIdentity } = { child };
  spawnedChildren.push(tracked);

  return await new Promise<StartedLoopbackHost>((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for lattice-host serve ready JSON. stdout=${stdoutBuf} stderr=${stderrBuf}`));
    }, 15_000);

    const onError = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };
    const onExit = (code: number | null) => {
      clearTimeout(timer);
      reject(new Error(`lattice-host exited before ready (code=${String(code)}). stderr=${stderrBuf}`));
    };

    child.once('error', onError);
    child.once('exit', onExit);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) return;
      const line = stdoutBuf.slice(0, nl).trim();
      try {
        const parsed = JSON.parse(line) as {
          ready?: boolean;
          endpoint?: string;
          port?: number;
          keyFingerprint?: string;
          processIdentity?: VerifiedTaskProcessIdentity;
        };
        if (parsed.ready && parsed.endpoint && typeof parsed.port === 'number' && parsed.keyFingerprint && parsed.processIdentity) {
          clearTimeout(timer);
          child.off('error', onError);
          child.off('exit', onExit);
          tracked.identity = parsed.processIdentity;
          resolve({
            child,
            endpoint: parsed.endpoint,
            port: parsed.port,
            keyFingerprint: parsed.keyFingerprint,
            pairingKey: opts.pairingKey,
            processIdentity: parsed.processIdentity,
          });
        }
      } catch {
        // Wait for complete JSON line.
      }
    });
  });
}

async function stopTrackedChild(entry: { child: ChildProcess; identity?: VerifiedTaskProcessIdentity }): Promise<void> {
  const { child } = entry;
  if (child.exitCode !== null || child.killed) return;
  const identity = entry.identity
    ?? (typeof child.pid === 'number' ? captureTaskProcessIdentity(child.pid, undefined, process.execPath) : undefined);
  if (identity?.verified) {
    await terminateVerifiedTaskProcess(identity, { graceMs: 3000 });
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch {}
  }
  while (spawnedChildren.length > 0) {
    await stopTrackedChild(spawnedChildren.pop()!);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('Stage 8 / WP-6 Preparation (Loopback Fixtures & Stand-Ins ONLY)', () => {
  it('builds a standalone non-Electron lattice-host bundle in a temp outdir with zero direct or transitive electron imports', async () => {
    const outDir = makeTempDir('lattice-host-build-');
    const result = await buildHeadlessHost({ outDir });

    expect(fs.existsSync(result.bundlePath)).toBe(true);
    expect(fs.existsSync(result.manifestPath)).toBe(true);
    expect(result.manifest.name).toBe('lattice-host');
    expect(result.manifest.electronImports).toBe(0);
    expect(result.manifest.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Static repo check across server/headless-host/
    const hostCheck = checkHostImports(REPO_ROOT, { hostRoots: ['server/headless-host'] });
    expect(hostCheck.violations).toEqual([]);

    // Built bundle inspection: zero electron or electron-updater specifiers
    const bundleSource = fs.readFileSync(result.bundlePath, 'utf8');
    const specifiers = extractModuleSpecifiers(result.bundlePath, bundleSource);
    const electronSpecs = specifiers.filter((s) => /^electron(?:-updater)?(?:\/|$)/.test(s.trim()));
    expect(electronSpecs).toEqual([]);
    expect(bundleSource).not.toMatch(/['"]electron(?:-updater)?['"]/);

    // Execute the built bundle directly with plain Node (--capabilities)
    const allowedRoot = makeTempDir('lattice-built-caps-root-');
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [result.bundlePath, '--capabilities', '--allowed-root', allowedRoot], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      spawnedChildren.push({ child });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
      child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      child.once('exit', (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`bundle --capabilities failed (code=${String(code)}): ${stderr}`));
      });
    });

    const caps = JSON.parse(out) as { protocolVersion: number; providers: string[]; allowedRoots: string[] };
    expect(caps.protocolVersion).toBe(1);
    expect(caps.providers).not.toContain('cursor');
    expect(caps.allowedRoots).toHaveLength(1);
  }, 30_000);

  it('enforces strict loopback-only bindings in CLI serve args and transport endpoints (Amendment 5 / Rule 6)', () => {
    const allowedRoot = makeTempDir('lattice-cli-serve-root-');
    const parsed = parseHeadlessHostCliArgs(['serve', '--allowed-root', allowedRoot, '--port', '0']);
    expect(parsed.mode).toBe('serve');
    expect(parsed.host).toBe('127.0.0.1');
    expect(parsed.port).toBe(0);
    expect(parsed.allowedRoots).toEqual([allowedRoot]);

    // Refuse non-loopback bind hosts
    expect(() => parseHeadlessHostCliArgs(['serve', '--host', '0.0.0.0', '--allowed-root', allowedRoot])).toThrow(/loopback|127\.0\.0\.1/i);
    expect(() => parseHeadlessHostCliArgs(['serve', '--host', '192.168.1.50', '--allowed-root', allowedRoot])).toThrow(/loopback|127\.0\.0\.1/i);
    expect(() => parseHeadlessHostCliArgs(['serve', '--host', 'example.com', '--allowed-root', allowedRoot])).toThrow(/loopback|127\.0\.0\.1/i);

    // Refuse non-loopback client endpoints
    expect(() => assertLoopbackEndpointUrl('http://127.0.0.1:49999')).not.toThrow();
    expect(() => assertLoopbackEndpointUrl('http://192.168.1.50:49999')).toThrow(/loopback/i);
    expect(() => assertLoopbackEndpointUrl('https://example.com:443')).toThrow(/loopback|http/i);
    expect(() => assertLoopbackEndpointUrl('http://0.0.0.0:49999')).toThrow(/loopback/i);
    expect(() => assertLoopbackEndpointUrl('ssh://127.0.0.1:22')).toThrow(/http/i);
  });

  it('verifies PID + creation time before terminating a task process and refuses PID reuse (Amendment 10)', async () => {
    let alive = true;
    let currentStart = '2026-12-06T20:00:00.0000000Z';
    const killedPids: number[] = [];

    const inspector: TaskProcessInspector = {
      isPidAlive: () => alive,
      readCreationTime: () => currentStart,
      sendSignal: (pid) => {
        killedPids.push(pid);
        alive = false;
      },
    };

    const identity = captureTaskProcessIdentity(424242, inspector);
    expect(identity).toEqual({ pid: 424242, creationTime: '2026-12-06T20:00:00.0000000Z', verified: true });
    expect(verifyTaskProcessIdentity(identity, inspector)).toBe('alive_verified');

    // Simulate OS PID reuse (different creationTime) -> MUST refuse to signal!
    currentStart = '2026-12-06T20:05:00.0000000Z';
    expect(verifyTaskProcessIdentity(identity, inspector)).toBe('pid_reused');
    const reusedOutcome = await terminateVerifiedTaskProcess(identity, { inspector, graceMs: 50 });
    expect(reusedOutcome.terminated).toBe(false);
    expect(reusedOutcome.identityVerified).toBe(false);
    expect(reusedOutcome.reason).toBe('pid_reused');
    expect(killedPids).toEqual([]);

    // Matching creationTime -> terminates cleanly and verifies identity.
    currentStart = '2026-12-06T20:00:00.0000000Z';
    const killedOutcome = await terminateVerifiedTaskProcess(identity, { inspector, graceMs: 50 });
    expect(killedOutcome.terminated).toBe(true);
    expect(killedOutcome.identityVerified).toBe(true);
    expect(killedOutcome.reason).toBe('killed_verified');
    expect(killedPids).toEqual([424242]);
  });

  it('gates /api/headless-hosts/* OFF by default and requires the page key + approval token', async () => {
    const h = testApp();
    cleanups.push(async () => {
      await h.ctx.orchestration.stop();
      await h.ctx.rooms?.stop();
    });

    // Without page key -> 403 before route runs
    const noKeyGet = await call(h.app, 'GET', '/api/headless-hosts/status', undefined, NO_PAGE_KEY);
    expect(noKeyGet.status).toBe(403);
    expect(noKeyGet.json.error).toBe(READ_PAGE_ONLY);

    const noKeyPost = await call(h.app, 'POST', '/api/headless-hosts/pair', { label: 'x' }, NO_PAGE_KEY);
    expect(noKeyPost.status).toBe(403);
    expect(noKeyPost.json.error).toBe(PAGE_ONLY);

    // With page key, switch OFF (default) -> 404 HEADLESS_HOST_OFF
    const offStatus = await call(h.app, 'GET', '/api/headless-hosts/status');
    expect(offStatus.status).toBe(404);
    expect(offStatus.json.code).toBe('HEADLESS_HOST_OFF');

    const page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const offPair = await call(h.app, 'POST', '/api/headless-hosts/pair', {
      endpoint: 'http://127.0.0.1:49999',
      pairingKey: 'lhp_test',
      label: 'Test',
      allowedRoots: [h.root],
    }, page);
    expect(offPair.status).toBe(404);
    expect(offPair.json.code).toBe('HEADLESS_HOST_OFF');
  });

  it('proves Must-Hold 1-5 end-to-end against real second loopback lattice-host Node child processes (pair, worktree task + SHA-256 artifact, allowlist/no-vault, disconnect/fencing/replay, verified Stop, immediate revoke)', async () => {
    // 1. Build standalone non-Electron bundle in temp outdir
    const outDir = makeTempDir('lattice-e2e-build-');
    const built = await buildHeadlessHost({ outDir });

    // 2. Prepare isolated roots + vault (never forwarded!)
    const baseDir = makeTempDir('lattice-e2e-workspace-');
    const rootA = path.join(baseDir, 'host-a-root');
    const worktreeA = path.join(rootA, 'wt-alpha');
    const rootB = path.join(baseDir, 'host-b-root');
    const worktreeB = path.join(rootB, 'wt-beta');
    const outsideDir = path.join(baseDir, 'outside-secret');
    const vaultDir = path.join(baseDir, 'obsidian-vault');
    fs.mkdirSync(worktreeA, { recursive: true });
    fs.mkdirSync(worktreeB, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'PrivateNote.md'), 'top secret vault note', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'outside content', 'utf8');

    // 3. Spawn TWO real standalone loopback lattice-host child processes
    const hostAProc = await startBuiltLoopbackHost(built.bundlePath, {
      allowedRoots: [rootA],
      pairingKey: `lhp_${crypto.randomBytes(16).toString('hex')}`,
      vaultPaths: [vaultDir],
    });
    const hostBProc = await startBuiltLoopbackHost(built.bundlePath, {
      allowedRoots: [rootB],
      pairingKey: `lhp_${crypto.randomBytes(16).toString('hex')}`,
      vaultPaths: [vaultDir],
    });

    // 4. Create app context with WP-6 headlessHost switch explicitly ON (loopback stand-in test only)
    const h = testApp({ vaultPath: vaultDir });
    const ctxWithHeadless = createContext(h.config, {
      seedReal: false,
      discoverVault: false,
      activityBackground: false,
      nativeHostFlags: { shadowDb: true, headlessHost: true },
      nativeHostsOptions: { installChannel: 'v2', vaultPaths: [vaultDir] },
    });
    await ctxWithHeadless.nativeHosts!.start();
    const app = createApp(ctxWithHeadless);
    cleanups.push(async () => {
      await ctxWithHeadless.nativeHosts?.stop();
      await ctxWithHeadless.orchestration.stop();
      await ctxWithHeadless.rooms?.stop();
      await h.ctx.orchestration.stop();
      await h.ctx.rooms?.stop();
    });

    const page = { origin: ORIGIN, 'x-agentic-os-approval': ctxWithHeadless.orchestration.approvalToken };

    // Wrong pairing key must fail
    const badPair = await call(app, 'POST', '/api/headless-hosts/pair', {
      hostId: 'host_bad01',
      endpoint: hostAProc.endpoint,
      pairingKey: 'lhp_wrong_key_0000',
      label: 'Loopback Host A',
      allowedRoots: [rootA],
    }, page);
    expect(badPair.status).toBe(403);

    // Pair Host A and Host B with valid keys (Must-Hold 1)
    const pairA = await call(app, 'POST', '/api/headless-hosts/pair', {
      hostId: 'host_loop_a',
      endpoint: hostAProc.endpoint,
      pairingKey: hostAProc.pairingKey,
      label: 'Loopback Host A',
      allowedRoots: [rootA],
    }, page);
    expect(pairA.status).toBe(201);
    expect(pairA.json.host.hostId).toBe('host_loop_a');
    expect(pairA.json.host.status).toBe('paired');
    expect(pairA.json.host.keyFingerprint).toBe(hostAProc.keyFingerprint);
    expect(JSON.stringify(pairA.json)).not.toContain(hostAProc.pairingKey);
    expect(JSON.stringify(pairA.json)).not.toMatch(/lht_[a-f0-9]{64}/);

    // Re-using the burned one-time pairing key on an already-paired host must fail (409)
    const replayPairA = await call(app, 'POST', '/api/headless-hosts/pair', {
      hostId: 'host_replay_a',
      endpoint: hostAProc.endpoint,
      pairingKey: hostAProc.pairingKey,
      label: 'Replay Pair A',
      allowedRoots: [rootA],
    }, page);
    expect(replayPairA.status).toBe(409);

    const pairB = await call(app, 'POST', '/api/headless-hosts/pair', {
      hostId: 'host_loop_b',
      endpoint: hostBProc.endpoint,
      pairingKey: hostBProc.pairingKey,
      label: 'Loopback Host B',
      allowedRoots: [rootB],
    }, page);
    expect(pairB.status).toBe(201);

    // Status route shows both hosts truthfully online and remoteInfraDeployed: false
    const statusRes = await call(app, 'GET', '/api/headless-hosts/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.json.summary.pairedCount).toBe(2);
    expect(statusRes.json.summary.remoteInfraDeployed).toBe(false);
    expect(statusRes.json.hosts).toHaveLength(2);
    expect(statusRes.json.hosts[0].connectivity).toBe('online');

    // Must-Hold 2: Worktree-scoped stand-in task returns artifact with verified SHA-256 hash
    const submitArt = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_art_01',
      orderingScope: 'worktree:wt-alpha',
      provider: 'claude',
      worktreePath: worktreeA,
      payload: {
        mode: 'standin-artifact',
        artifactRelativePath: 'reports/standin-result.txt',
        artifactContent: 'verified-worktree-output-payload',
      },
    }, page);
    expect(submitArt.status).toBe(201);

    // Wait briefly for the real child process stand-in artifact task to complete and pull artifact
    let completed = false;
    for (let i = 0; i < 40; i++) {
      const poll = await call(app, 'GET', '/api/headless-hosts/operations/op_art_01?sync=1');
      if (poll.json.operation?.state === 'completed') {
        completed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(completed).toBe(true);

    const pullRes = await call(app, 'POST', '/api/headless-hosts/operations/op_art_01/pull-artifacts', {}, page);
    expect(pullRes.status).toBe(200);
    expect(pullRes.json.artifacts).toHaveLength(1);
    const expectedHash = crypto.createHash('sha256').update('verified-worktree-output-payload', 'utf8').digest('hex');
    expect(pullRes.json.artifacts[0].sha256).toBe(expectedHash);
    expect(pullRes.json.artifacts[0].relativePath).toBe('reports/standin-result.txt');
    expect(fs.readFileSync(pullRes.json.artifacts[0].storedPath, 'utf8')).toBe('verified-worktree-output-payload');

    // Must-Hold 4: Allowlist enforcement + zero vault/secret forwarding
    const outsideRes = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_outside_01',
      orderingScope: 'worktree:outside',
      provider: 'claude',
      worktreePath: outsideDir,
    }, page);
    expect(outsideRes.status).toBe(403);

    const escapeLink = path.join(rootA, 'escape-junction');
    fs.symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    const symlinkRes = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_symlink_01',
      orderingScope: 'worktree:symlink',
      provider: 'claude',
      worktreePath: escapeLink,
    }, page);
    expect(symlinkRes.status).toBe(403);
    expect(symlinkRes.json.code).toBe('SYMLINK_ESCAPE');

    const vaultPathRes = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_vault_path_01',
      orderingScope: 'worktree:vault',
      provider: 'claude',
      worktreePath: vaultDir,
    }, page);
    expect(vaultPathRes.status).toBe(403);
    expect(vaultPathRes.json.code).toBe('FORBIDDEN_VAULT_PATH');

    const vaultEnvRes = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_vault_env_01',
      orderingScope: 'worktree:wt-alpha',
      provider: 'claude',
      worktreePath: worktreeA,
      env: { AGENTIC_OS_VAULT: vaultDir },
    }, page);
    expect(vaultEnvRes.status).toBe(403);

    const secretEnvRes = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_secret_env_01',
      orderingScope: 'worktree:wt-alpha',
      provider: 'claude',
      worktreePath: worktreeA,
      env: { ANTHROPIC_API_KEY: 'sk-ant-never-forward' },
    }, page);
    expect(secretEnvRes.status).toBe(403);

    // Must-Hold 3: Mid-task disconnect -> unreachable + uncertain_unreachable, refuse blind mutating reassign, refuse stale epoch, replay journal on reconnect
    const submitLong = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_disconnect_01',
      orderingScope: 'worktree:shared-scope',
      provider: 'codex',
      worktreePath: worktreeA,
      mutating: true,
      payload: {
        mode: 'standin-sleep',
        durationMs: 1500,
        progressMessage: 'step-while-disconnected',
      },
    }, page);
    expect(submitLong.status).toBe(201);

    // Cut network link mid-task
    const discRes = await call(app, 'POST', '/api/headless-hosts/host_loop_a/disconnect', {
      reason: 'Simulated mid-task link cut',
    }, page);
    expect(discRes.status).toBe(200);
    expect(discRes.json.transitionedOperationIds).toContain('op_disconnect_01');

    // Status truthfully reports host_loop_a unreachable and op_disconnect_01 uncertain_unreachable
    const statusMid = await call(app, 'GET', '/api/headless-hosts/status');
    expect(statusMid.json.summary.unreachableCount).toBe(1);
    const hostAEntry = statusMid.json.hosts.find((x: { hostId: string }) => x.hostId === 'host_loop_a');
    expect(hostAEntry.connectivity).toBe('unreachable');
    const opMid = await call(app, 'GET', '/api/headless-hosts/operations/op_disconnect_01');
    expect(opMid.json.operation.state).toBe('uncertain_unreachable');

    // Blind mutating reassignment on same orderingScope to healthy Host B MUST be refused!
    const blindReassign = await call(app, 'POST', '/api/headless-hosts/host_loop_b/operations', {
      operationId: 'op_blind_reassign',
      orderingScope: 'worktree:shared-scope',
      provider: 'codex',
      worktreePath: worktreeB,
      mutating: true,
    }, page);
    expect(blindReassign.status).toBe(409);
    expect(blindReassign.json.code).toBe('HOST_UNCERTAIN_UNREACHABLE');

    // Wait for remote host A's stand-in task to finish while disconnected, then reconnect & replay journal
    await new Promise((r) => setTimeout(r, 1800));
    const reconRes = await call(app, 'POST', '/api/headless-hosts/host_loop_a/reconnect', {}, page);
    expect(reconRes.status).toBe(200);
    expect(reconRes.json.hostOnline).toBe(true);
    expect(reconRes.json.replayedEventCount).toBeGreaterThanOrEqual(2);

    const opAfterRecon = await call(app, 'GET', '/api/headless-hosts/operations/op_disconnect_01');
    expect(opAfterRecon.json.operation.state).toBe('completed');
    const seqs = opAfterRecon.json.operation.events.map((e: { seq: number }) => e.seq);
    expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));

    // Stale fencing epoch submit must be refused after epoch bump
    const bumpRes = await call(app, 'POST', '/api/headless-hosts/host_loop_a/bump-epoch', {}, page);
    expect(bumpRes.status).toBe(200);
    expect(bumpRes.json.fencingEpoch).toBe(2);

    const staleSubmit = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_stale_epoch_01',
      orderingScope: 'worktree:wt-alpha',
      provider: 'claude',
      worktreePath: worktreeA,
      fencingEpoch: 1,
    }, page);
    expect(staleSubmit.status).toBe(409);
    expect(staleSubmit.json.code).toBe('STALE_FENCING_EPOCH');

    // Must-Hold 5: Stop from app terminates long-lived remote stand-in task cleanly with verified PID + creation time
    const submitStoppable = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_stop_01',
      orderingScope: 'worktree:wt-stop',
      provider: 'claude',
      worktreePath: worktreeA,
      payload: {
        mode: 'standin-sleep',
        durationMs: 30_000,
      },
    }, page);
    expect(submitStoppable.status).toBe(201);

    const stopRes = await call(app, 'POST', '/api/headless-hosts/operations/op_stop_01/stop', {
      reason: 'Owner pressed Stop',
    }, page);
    expect(stopRes.status).toBe(200);
    expect(stopRes.json.stopped).toBe(true);
    expect(stopRes.json.identityVerified).toBe(true);
    expect(stopRes.json.operation.state).toBe('stopped');

    // Must-Hold 1 (Revocation): Revoking Host A immediately ends its access
    const revokeRes = await call(app, 'POST', '/api/headless-hosts/host_loop_a/revoke', {
      reason: 'Unpaired by owner',
    }, page);
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.json.host.status).toBe('revoked');
    expect(revokeRes.json.remoteNotified).toBe(true);

    // Subsequent submit to revoked host fails immediately
    const afterRevoke = await call(app, 'POST', '/api/headless-hosts/host_loop_a/operations', {
      operationId: 'op_after_revoke_01',
      orderingScope: 'worktree:wt-alpha',
      provider: 'claude',
      worktreePath: worktreeA,
    }, page);
    expect(afterRevoke.status).toBe(403);

    // Remote loopback host itself reports permanently revoked
    const transport = new LoopbackHttpHostTransport();
    const healthAfterRevoke = await transport.health(hostAProc.endpoint);
    expect(healthAfterRevoke.ok).toBe(false);
    expect(healthAfterRevoke.revoked).toBe(true);
    expect(healthAfterRevoke.paired).toBe(false);
  }, 60_000);
});
