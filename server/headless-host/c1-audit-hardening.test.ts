import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LatticeDb } from '../db/lattice-db.js';
import {
  assertNoAmbientSecretForwarding,
  assertPathWithinAllowedRoots,
  assertSafeRelativeArtifactPath,
  HeadlessExecutionHost,
  HeadlessHostAllowlistError,
  HeadlessHostCoordinator,
  HeadlessHostLoopbackServer,
  HeadlessHostRegistry,
  HeadlessHostRegistryError,
  HeadlessHostTransportError,
  LoopbackHttpHostTransport,
  validateAllowedRoots,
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
  const dir = makeTempDir('lattice-c1-wp6-db-');
  const db = LatticeDb.open(dir, now ? { now } : undefined);
  openDbs.push(db);
  return db;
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

describe('Batch C1 WP-6 Security & Reliability Audit Hardening', () => {
  it('WP6-GAP-1: HeadlessHostLoopbackServer never invokes sync process-custody helpers on HTTP paths (uses async custody)', async () => {
    const hostServerSrc = fs.readFileSync(path.join(import.meta.dirname, 'host-server.ts'), 'utf8');
    // Must not import or call synchronous captureTaskProcessIdentity / execFileSync / spawnSync on HTTP paths
    expect(hostServerSrc).not.toMatch(/\bexecFileSync\b|\bspawnSync\b|\bexecSync\b/);
    expect(hostServerSrc).not.toMatch(/\bcaptureTaskProcessIdentity\(/);

    const root = makeTempDir('lattice-c1-async-root-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    let asyncInspections = 0;
    const server = new HeadlessHostLoopbackServer({
      allowedRoots: [root],
      pairingKey,
      processInspector: {
        isPidAlive: () => true,
        readCreationTime: () => {
          throw new Error('Sync readCreationTime must not be called when readIdentityAsync is available');
        },
        readIdentityAsync: async () => {
          asyncInspections += 1;
          return { creationTime: '2026-12-09T04:00:00.000Z', executable: process.execPath };
        },
        sendSignal: () => undefined,
      },
    });
    openServers.push(server);
    const ready = await server.start();
    expect(ready.processIdentity.verified).toBe(true);
    expect(asyncInspections).toBeGreaterThanOrEqual(1);
  });

  it('WP6-GAP-2a: HeadlessHostLoopbackServer enforces live session token expiry on Bearer auth', async () => {
    let nowMs = Date.parse('2026-12-09T04:00:00.000Z');
    const now = () => new Date(nowMs);

    const root = makeTempDir('lattice-c1-exp-root-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const server = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey, now });
    openServers.push(server);
    const ready = await server.start();

    const db = openTempDb(now);
    const registry = new HeadlessHostRegistry(db, { now });
    const executionHost = new HeadlessExecutionHost({ registry, now });
    let capturedToken = '';
    const innerTransport = new LoopbackHttpHostTransport();
    const spyTransport: LoopbackHttpHostTransport = Object.assign(Object.create(Object.getPrototypeOf(innerTransport)), innerTransport, {
      activatePairing(endpoint: string, req: Parameters<LoopbackHttpHostTransport['activatePairing']>[1]) {
        capturedToken = req.sessionToken;
        return innerTransport.activatePairing(endpoint, req);
      },
    });
    const coordinator = new HeadlessHostCoordinator({ registry, executionHost, transport: spyTransport });

    await coordinator.pairLoopbackHost({
      hostId: 'host_exp_test',
      label: 'Expiry Host',
      endpoint: ready.endpoint,
      pairingKey,
      allowedRoots: [root],
      tokenTtlSeconds: 60,
    });

    // Advance live clock to exact expiry (60s)
    nowMs += 60_000;

    // 1. Direct HTTP call to lattice-host with expired Bearer token MUST fail closed with 403 TOKEN_EXPIRED
    let caughtDirect: unknown;
    try {
      await innerTransport.queryOperation(ready.endpoint, capturedToken, 'op_any', 0);
    } catch (err) {
      caughtDirect = err;
    }
    expect(caughtDirect).toBeInstanceOf(HeadlessHostTransportError);
    expect((caughtDirect as HeadlessHostTransportError).statusCode).toBe(403);
    expect((caughtDirect as HeadlessHostTransportError).remoteCode).toBe('TOKEN_EXPIRED');

    // 2. Coordinator execution operations MUST fail closed on expired session token before touching transport,
    //    while reconnectHost falls back to narrowly scoped recovery_only mode without restoring execution authority!
    await expect(coordinator.submitOperation({
      operationId: 'op_after_expiry',
      orderingScope: 'worktree:exp',
      hostId: 'host_exp_test',
      provider: 'claude',
      worktreePath: wt,
    })).rejects.toMatchObject({
      code: 'TOKEN_EXPIRED',
    });
    await expect(coordinator.bumpFencingEpoch('host_exp_test')).rejects.toMatchObject({
      code: 'TOKEN_EXPIRED',
    });
    const reconExpired = await coordinator.reconnectHost('host_exp_test');
    expect(reconExpired.mode).toBe('recovery_only');
    expect(reconExpired.executionRestored).toBe(false);
    expect(reconExpired.hostOnline).toBe(false);
  });

  it('WP6-GAP-2b: HeadlessHostLoopbackServer re-verifies revocation after async body read (no spawn after in-flight revoke)', async () => {
    const root = makeTempDir('lattice-c1-inflight-root-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const pairingKey = `lhp_${crypto.randomBytes(16).toString('hex')}`;

    const server = new HeadlessHostLoopbackServer({ allowedRoots: [root], pairingKey });
    openServers.push(server);
    const ready = await server.start();

    const db = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });
    const transport = new LoopbackHttpHostTransport();

    const chal = registry.initiatePairing({
      hostId: 'host_race_rev',
      label: 'Race Revoke Host',
      transport: 'stdio_loopback',
      endpoint: ready.endpoint,
      allowedRoots: [root],
    });
    const signed = await transport.requestPairingChallenge(ready.endpoint, {
      pairingKey,
      hostId: chal.hostId,
      challengeId: chal.challengeId,
      challengePayload: chal.challengePayload,
    });
    const paired = registry.completePairing({
      challengeId: chal.challengeId,
      publicKeyPem: signed.publicKeyPem,
      signatureBase64: signed.signatureBase64,
      capabilities: signed.capabilities,
    });
    const issued = registry.issueSessionToken(paired.hostId, ['execute', 'artifact'], 300);
    await transport.activatePairing(ready.endpoint, {
      pairingKey,
      hostId: paired.hostId,
      sessionToken: issued.token,
      fencingEpoch: issued.fencingEpoch,
      allowedRoots: paired.allowedRoots,
      tokenExpiresAt: issued.expiresAt,
    });

    // Open a slow POST /v1/operations request whose headers pass initial Bearer check before /v1/revoke completes
    const payloadStr = JSON.stringify({
      operationId: 'op_race_after_revoke',
      orderingScope: 'worktree:race',
      hostId: paired.hostId,
      fencingEpoch: issued.fencingEpoch,
      provider: 'claude',
      worktreePath: wt,
      payload: { mode: 'standin-artifact', artifactRelativePath: 'out/should-not-exist.txt', artifactContent: 'leaked' },
    });
    const splitAt = Math.floor(payloadStr.length / 2);

    const raceResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: ready.port,
          path: '/v1/operations',
          method: 'POST',
          headers: {
            host: `127.0.0.1:${ready.port}`,
            authorization: `Bearer ${issued.token}`,
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payloadStr, 'utf8')),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      // Send first half so server enters handleRequest, passes initial verifyBearerToken, and awaits readJsonBody
      req.write(payloadStr.slice(0, splitAt), 'utf8', () => {
        setTimeout(() => {
          void transport.revokeHost(ready.endpoint, issued.token, 'Revoked mid-request').then(() => {
            req.end(payloadStr.slice(splitAt), 'utf8');
          }, reject);
        }, 40);
      });
    });

    expect(raceResult.status).toBe(403);
    expect(JSON.parse(raceResult.body)).toMatchObject({ code: 'HOST_REVOKED' });
    expect(fs.existsSync(path.join(wt, 'out', 'should-not-exist.txt'))).toBe(false);
    expect(executionHost.getOperation('op_race_after_revoke')).toBeUndefined();
  });

  it('WP6-GAP-2c: reconcileOnReconnect re-checks revocation across async queryRemoteOperation boundary', async () => {
    const root = makeTempDir('lattice-c1-recon-rev-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });

    const db = openTempDb();
    const registry = new HeadlessHostRegistry(db);
    const executionHost = new HeadlessExecutionHost({ registry });

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const chal = registry.initiatePairing({
      hostId: 'host_recon_rev',
      label: 'Recon Revoke',
      transport: 'stdio_loopback',
      allowedRoots: [root],
    });
    const sig = crypto.sign(null, Buffer.from(chal.challengePayload, 'utf8'), privateKey).toString('base64');
    registry.completePairing({
      challengeId: chal.challengeId,
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      signatureBase64: sig,
    });
    const tok = registry.issueSessionToken('host_recon_rev', ['execute', 'artifact'], 300);

    executionHost.submitOperation({
      operationId: 'op_recon_1',
      orderingScope: 'worktree:recon',
      hostId: 'host_recon_rev',
      sessionToken: tok.token,
      fencingEpoch: tok.fencingEpoch,
      provider: 'claude',
      worktreePath: wt,
    });
    executionHost.markUnreachable('host_recon_rev', 'Link lost');

    // Revoke host DURING async queryRemoteOperation -> reconcileOnReconnect MUST fail closed without marking op completed/running
    await expect(
      executionHost.reconcileOnReconnect('host_recon_rev', async () => {
        registry.revokeHost('host_recon_rev', 'Revoked during reconnect query');
        return { status: 'completed', events: [] };
      }),
    ).rejects.toThrow(HeadlessHostRegistryError);

    expect(executionHost.getOperation('op_recon_1')?.state).toBe('uncertain_unreachable');
  });

  it('WP6-GAP-3: blocks credential dirs (~/.aws, ~/.claude, ~/.codex, ~/.gnupg, ~/.kube, ~/.docker) and refuses artifact symlink exfiltration', () => {
    const fakeHome = makeTempDir('lattice-c1-fakehome-');
    const allowedRoot = makeTempDir('lattice-c1-allowed-');
    const opts = { homeDir: fakeHome };

    for (const dirName of ['.aws', '.claude', '.codex', '.gnupg', '.kube', '.docker', '.azure', '.gemini']) {
      const credDir = path.join(fakeHome, dirName);
      fs.mkdirSync(credDir, { recursive: true });
      expect(() => validateAllowedRoots([credDir], opts), `validateAllowedRoots should reject ${dirName}`).toThrow(HeadlessHostAllowlistError);
      expect(() => assertPathWithinAllowedRoots(path.join(allowedRoot, dirName, 'config'), [allowedRoot], opts), `assertPathWithinAllowedRoots should reject ${dirName}`).toThrow(HeadlessHostAllowlistError);
      expect(() => assertSafeRelativeArtifactPath(`${dirName}/config`, opts), `assertSafeRelativeArtifactPath should reject ${dirName}`).toThrow(HeadlessHostAllowlistError);
      expect(() => assertNoAmbientSecretForwarding({ mounts: [credDir], homeDir: fakeHome }), `assertNoAmbientSecretForwarding should reject ${dirName}`).toThrow(HeadlessHostAllowlistError);
    }
  });
});
