import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readLatticeSchemaMarker } from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import {
  assertNoAmbientSecretForwarding,
  assertPathWithinAllowedRoots,
  HeadlessExecutionHost,
  HeadlessExecutionHostError,
  HeadlessHostAllowlistError,
  HeadlessHostRegistry,
  HeadlessHostRegistryError,
  isHeadlessHostMain,
  LoopbackExecutionWorker,
  runHeadlessHostCli,
} from './index.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openTempDb(now?: () => Date): { dir: string; db: LatticeDb } {
  const dir = makeTempDir('lattice-headless-db-');
  const db = LatticeDb.open(dir, now ? { now } : {});
  openDbs.push(db);
  return { dir, db };
}

function generateEd25519Pair(): { publicKeyPem: string; privateKey: crypto.KeyObject } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

function signChallenge(challengePayload: string, privateKey: crypto.KeyObject): string {
  return crypto.sign(null, Buffer.from(challengePayload, 'utf8'), privateKey).toString('base64');
}

function expectCodedError(fn: () => unknown, expectedCode: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as { code?: unknown }).code).toBe(expectedCode);
}

afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('WP-6 Track E: Headless Execution Host Foundations', () => {
  describe('Ed25519 mutual pairing & hashed capability tokens', () => {
    it('completes Ed25519 pairing atomically and rejects tampered signatures, expired challenges, and non-Ed25519 keys', () => {
      let currentMs = Date.parse('2026-12-04T10:00:00.000Z');
      const now = () => new Date(currentMs);
      const { dir, db } = openTempDb(now);
      const allowedRoot = makeTempDir('lattice-allowed-root-');
      const registry = new HeadlessHostRegistry(db, { now, challengeTtlSeconds: 60 });

      const keyPair = generateEd25519Pair();
      const challenge = registry.initiatePairing({
        hostId: 'host_local01',
        label: 'Local Loopback Worker',
        transport: 'stdio_loopback',
        allowedRoots: [allowedRoot],
      });

      // Tampered signature must be rejected without writing to SQLite.
      const validSig = signChallenge(challenge.challengePayload, keyPair.privateKey);
      const tamperedSig = Buffer.from(validSig, 'base64');
      tamperedSig[0] = (tamperedSig[0]! ^ 0xff) & 0xff;
      expectCodedError(() => {
        registry.completePairing({
          challengeId: challenge.challengeId,
          publicKeyPem: keyPair.publicKeyPem,
          signatureBase64: tamperedSig.toString('base64'),
        });
      }, 'SIGNATURE_INVALID');
      expect(registry.listPairings()).toHaveLength(0);

      // Expired challenge must be rejected.
      const expChallenge = registry.initiatePairing({
        hostId: 'host_exp01',
        label: 'Expiring Worker',
        transport: 'local_pipe',
        allowedRoots: [allowedRoot],
      });
      currentMs += 61_000;
      expectCodedError(() => {
        registry.completePairing({
          challengeId: expChallenge.challengeId,
          publicKeyPem: keyPair.publicKeyPem,
          signatureBase64: signChallenge(expChallenge.challengePayload, keyPair.privateKey),
        });
      }, 'CHALLENGE_EXPIRED');

      // Non-Ed25519 key (RSA) must be rejected.
      const rsaChallenge = registry.initiatePairing({
        hostId: 'host_rsa01',
        label: 'RSA Reject Test',
        transport: 'local_pipe',
        allowedRoots: [allowedRoot],
      });
      const rsaPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      expectCodedError(() => {
        registry.completePairing({
          challengeId: rsaChallenge.challengeId,
          publicKeyPem: rsaPair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          signatureBase64: Buffer.from('not-ed25519').toString('base64'),
        });
      }, 'SIGNATURE_INVALID');

      // Retired cursor provider in capabilities must be refused fail-closed.
      expectCodedError(() => {
        registry.initiatePairing({
          hostId: 'host_badprov',
          label: 'Bad Provider',
          transport: 'local_pipe',
          allowedRoots: [allowedRoot],
          capabilities: { providers: ['cursor' as unknown as 'claude'] },
        });
      }, 'UNSUPPORTED_BACKEND');

      // Valid Ed25519 pairing writes execution_hosts + host_pairings atomically.
      const validChallenge = registry.initiatePairing({
        hostId: 'host_local01',
        label: 'Local Loopback Worker',
        transport: 'stdio_loopback',
        allowedRoots: [allowedRoot],
      });
      const paired = registry.completePairing({
        challengeId: validChallenge.challengeId,
        publicKeyPem: keyPair.publicKeyPem,
        signatureBase64: signChallenge(validChallenge.challengePayload, keyPair.privateKey),
      });

      expect(paired.hostId).toBe('host_local01');
      expect(paired.status).toBe('paired');
      expect(paired.transport).toBe('stdio_loopback');
      expect(paired.fencingEpoch).toBe(1);
      expect(paired.keyFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect((paired as unknown as Record<string, unknown>).publicKeyPem).toBeUndefined();
      expect((paired as unknown as Record<string, unknown>).privateKey).toBeUndefined();

      const execHostRow = db.rawDb.prepare('SELECT id, status FROM execution_hosts WHERE id = ?').get('host_local01') as
        | { id: string; status: string }
        | undefined;
      expect(execHostRow).toEqual({ id: 'host_local01', status: 'online' });

      const summary = registry.getStatusSummary();
      expect(summary.remoteInfraDeployed).toBe(false);
      expect(summary.pairedCount).toBe(1);
      expect(summary.revokedCount).toBe(0);
      expect(summary.routing).toBe('local-loopback-foundation');

      // A2 downgrade marker: writing a SQLite-only host pairing flips ignoredByOlder to false before commit.
      const marker = readLatticeSchemaMarker(dir);
      expect(marker?.ignoredByOlder).toBe(false);
      expect(marker?.sqliteOnlyFeatures).toContain('headless_host');
    });

    it('stores ONLY SHA-256 token_hash in SQLite and enforces scopes, expiry, epoch bumps, and immediate revocation', () => {
      let currentMs = Date.parse('2026-12-04T11:00:00.000Z');
      const now = () => new Date(currentMs);
      const { db } = openTempDb(now);
      const allowedRoot = makeTempDir('lattice-token-root-');
      const registry = new HeadlessHostRegistry(db, { now });

      const keyPair = generateEd25519Pair();
      const chal = registry.initiatePairing({
        hostId: 'host_tok01',
        label: 'Token Worker',
        transport: 'local_pipe',
        allowedRoots: [allowedRoot],
      });
      registry.completePairing({
        challengeId: chal.challengeId,
        publicKeyPem: keyPair.publicKeyPem,
        signatureBase64: signChallenge(chal.challengePayload, keyPair.privateKey),
      });

      const issued = registry.issueSessionToken('host_tok01', ['execute', 'artifact'], 120);
      expect(issued.token).toMatch(/^lht_[a-f0-9]{64}$/);
      expect(issued.tokenHash).toBe(crypto.createHash('sha256').update(issued.token, 'utf8').digest('hex'));

      // Raw plaintext token MUST NEVER appear anywhere in SQLite tables or sanitized outputs.
      const allTokenRows = db.rawDb.prepare('SELECT * FROM host_session_tokens').all();
      const allPairingRows = db.rawDb.prepare('SELECT * FROM host_pairings').all();
      const allExecRows = db.rawDb.prepare('SELECT * FROM execution_hosts').all();
      expect(JSON.stringify(allTokenRows)).not.toContain(issued.token);
      expect(JSON.stringify(allPairingRows)).not.toContain(issued.token);
      expect(JSON.stringify(allExecRows)).not.toContain(issued.token);
      expect(JSON.stringify(registry.listPairings())).not.toContain(issued.token);
      expect(JSON.stringify(registry.getStatusSummary())).not.toContain(issued.token);
      expect(JSON.stringify(allTokenRows)).toContain(issued.tokenHash);

      // Valid verification & scope enforcement.
      const verified = registry.verifySessionToken(issued.token, 'execute');
      expect(verified.hostId).toBe('host_tok01');
      expect(verified.fencingEpoch).toBe(1);
      expectCodedError(() => registry.verifySessionToken(issued.token, 'admin'), 'TOKEN_SCOPE_DENIED');

      // Expiry enforcement.
      currentMs += 121_000;
      expectCodedError(() => registry.verifySessionToken(issued.token, 'execute'), 'TOKEN_EXPIRED');

      // Issue a fresh token, then bump fencing epoch -> old token immediately rejected with STALE_FENCING_EPOCH.
      const issued2 = registry.issueSessionToken('host_tok01', ['execute'], 300);
      expect(registry.verifySessionToken(issued2.token, 'execute').fencingEpoch).toBe(1);
      expect(registry.getStatusSummary().activeTokenCount).toBe(1);

      const newEpoch = registry.bumpFencingEpoch('host_tok01');
      expect(newEpoch).toBe(2);
      expectCodedError(() => registry.verifySessionToken(issued2.token, 'execute'), 'STALE_FENCING_EPOCH');
      expect(registry.getStatusSummary().activeTokenCount).toBe(0);

      // Issue epoch-2 token, record heartbeat, then revoke host -> immediate invalidation + epoch bump to 3.
      const issued3 = registry.issueSessionToken('host_tok01', ['execute'], 300);
      expect(registry.verifySessionToken(issued3.token, 'execute').fencingEpoch).toBe(2);
      const hb = registry.recordHeartbeat('host_tok01');
      expect(hb.lastHeartbeatAt).toBeTruthy();

      const revoked = registry.revokeHost('host_tok01', 'Owner revoked workstation');
      expect(revoked.status).toBe('revoked');
      expect(revoked.revocationReason).toBe('Owner revoked workstation');
      expect(revoked.fencingEpoch).toBe(3);

      expectCodedError(() => registry.verifySessionToken(issued3.token, 'execute'), 'TOKEN_REVOKED');
      expectCodedError(() => registry.issueSessionToken('host_tok01', ['execute'], 60), 'HOST_REVOKED');

      const execRow = db.rawDb.prepare('SELECT status FROM execution_hosts WHERE id = ?').get('host_tok01') as { status: string };
      expect(execRow.status).toBe('revoked');

      const summary = registry.getStatusSummary();
      expect(summary.pairedCount).toBe(0);
      expect(summary.revokedCount).toBe(1);
      expect(summary.activeTokenCount).toBe(0);
      expect(summary.remoteInfraDeployed).toBe(false);
    });
  });

  describe('Root allowlist & zero ambient secret forwarding', () => {
    it('allows valid existing and non-existent subpaths while refusing traversal, symlinks/junctions, .git/hooks, vault, ~/.ssh, and secrets', () => {
      const workspaceBase = makeTempDir('lattice-allowlist-base-');
      const allowedRoot = path.join(workspaceBase, 'allowed');
      const outsideRoot = path.join(workspaceBase, 'outside');
      const vaultRoot = path.join(workspaceBase, 'obsidian-vault');
      const fakeHome = path.join(workspaceBase, 'home');
      fs.mkdirSync(path.join(allowedRoot, 'repo', 'src'), { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });
      fs.mkdirSync(vaultRoot, { recursive: true });
      fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
      fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'outside-data', 'utf8');

      // Valid existing subpath & non-existent leaf subpath pass.
      const existingSub = path.join(allowedRoot, 'repo', 'src');
      const resolvedExisting = assertPathWithinAllowedRoots(existingSub, [allowedRoot], {
        vaultPaths: [vaultRoot],
        homeDir: fakeHome,
      });
      expect(resolvedExisting.toLowerCase()).toBe(fs.realpathSync(existingSub).toLowerCase());

      const futureLeaf = path.join(allowedRoot, 'repo', 'src', 'new-folder', 'output.ts');
      const resolvedFuture = assertPathWithinAllowedRoots(futureLeaf, [allowedRoot], {
        vaultPaths: [vaultRoot],
        homeDir: fakeHome,
      });
      expect(resolvedFuture.toLowerCase()).toContain(path.join('new-folder', 'output.ts').toLowerCase());

      // Empty allowlist and relative path refused.
      expectCodedError(() => assertPathWithinAllowedRoots(existingSub, []), 'EMPTY_ALLOWLIST');
      expectCodedError(() => assertPathWithinAllowedRoots('repo/src', [allowedRoot]), 'RELATIVE_PATH');

      // `..` traversal refused.
      expectCodedError(
        () => assertPathWithinAllowedRoots(`${allowedRoot}${path.sep}repo${path.sep}..${path.sep}..${path.sep}outside`, [allowedRoot]),
        'PATH_TRAVERSAL',
      );

      // Real symlink/junction escape outside allowedRoot refused.
      const escapeLink = path.join(allowedRoot, 'escape-link');
      fs.symlinkSync(outsideRoot, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
      expectCodedError(
        () => assertPathWithinAllowedRoots(path.join(escapeLink, 'secret.txt'), [allowedRoot]),
        'SYMLINK_ESCAPE',
      );

      // `.git/hooks` inside allowed root refused.
      expectCodedError(
        () => assertPathWithinAllowedRoots(path.join(allowedRoot, 'repo', '.git', 'hooks', 'pre-commit'), [allowedRoot]),
        'FORBIDDEN_GIT_HOOKS',
      );

      // `~/.ssh` refused (even if fakeHome were listed as an allowed root).
      expectCodedError(
        () => assertPathWithinAllowedRoots(path.join(fakeHome, '.ssh', 'id_ed25519'), [fakeHome], { homeDir: fakeHome }),
        'FORBIDDEN_SSH_PATH',
      );

      // Ambient Obsidian Vault refused (even if workspaceBase were listed).
      expectCodedError(
        () => assertPathWithinAllowedRoots(path.join(vaultRoot, 'Daily.md'), [workspaceBase], { vaultPaths: [vaultRoot] }),
        'FORBIDDEN_VAULT_PATH',
      );

      // SecretStore, page.key, *-key.json, .credentials.json, .env, auth.json refused even inside allowedRoot.
      const forbiddenInsideRoot = [
        path.join(allowedRoot, 'SecretStore', 'tokens.bin'),
        path.join(allowedRoot, 'data', 'page.key'),
        path.join(allowedRoot, 'data', 'voice', 'hermes-key.json'),
        path.join(allowedRoot, '.credentials.json'),
        path.join(allowedRoot, '.env'),
        path.join(allowedRoot, '.env.local'),
        path.join(allowedRoot, 'auth.json'),
      ];
      for (const badPath of forbiddenInsideRoot) {
        expect(() => assertPathWithinAllowedRoots(badPath, [allowedRoot])).toThrow(HeadlessHostAllowlistError);
      }

      // Ambient secret forwarding check: clean env passes, ambient vault/SSH/SecretStore/credential env/mounts fail.
      expect(() => assertNoAmbientSecretForwarding({
        env: { NODE_ENV: 'test', PATH: '/usr/bin' },
        mounts: [{ source: existingSub, target: '/workspace', kind: 'worktree' }],
        vaultPaths: [vaultRoot],
        homeDir: fakeHome,
      })).not.toThrow();

      expectCodedError(() => assertNoAmbientSecretForwarding({ mountAmbientVault: true }), 'AMBIENT_SECRET_FORWARDING_FORBIDDEN');
      expectCodedError(() => assertNoAmbientSecretForwarding({ mountAmbientSsh: true }), 'AMBIENT_SECRET_FORWARDING_FORBIDDEN');
      expectCodedError(() => assertNoAmbientSecretForwarding({ mountSecretStore: true }), 'AMBIENT_SECRET_FORWARDING_FORBIDDEN');
      expectCodedError(() => assertNoAmbientSecretForwarding({ SSH_AUTH_SOCK: '/tmp/ssh-agent.sock' }), 'AMBIENT_SECRET_FORWARDING_FORBIDDEN');
      expectCodedError(() => assertNoAmbientSecretForwarding({ AGENTIC_OS_VAULT: vaultRoot }), 'AMBIENT_SECRET_FORWARDING_FORBIDDEN');
      expectCodedError(() => assertNoAmbientSecretForwarding({ ANTHROPIC_API_KEY: 'sk-ant-test' }), 'AMBIENT_SECRET_FORWARDING_FORBIDDEN');
      expectCodedError(() => assertNoAmbientSecretForwarding({
        mounts: [{ source: path.join(fakeHome, '.ssh'), target: '/root/.ssh', kind: 'bind' }],
        homeDir: fakeHome,
      }), 'AMBIENT_SECRET_FORWARDING_FORBIDDEN');
    });
  });

  describe('Fencing runner, network partition reconciliation, and content-addressed artifacts', () => {
    it('refuses cursor, stale fencing_epoch, and blind mutating reassignment during network partition; deduplicates journal replay on reconnect', async () => {
      let currentMs = Date.parse('2026-12-04T12:00:00.000Z');
      const now = () => new Date(currentMs);
      const { dir, db } = openTempDb(now);
      const rootA = makeTempDir('lattice-host-a-');
      const rootB = makeTempDir('lattice-host-b-');
      const worktreeA = path.join(rootA, 'wt_alpha');
      const worktreeB = path.join(rootB, 'wt_beta');
      fs.mkdirSync(worktreeA, { recursive: true });
      fs.mkdirSync(worktreeB, { recursive: true });

      const registry = new HeadlessHostRegistry(db, { now });
      const workerA = new LoopbackExecutionWorker({ now });
      const runner = new HeadlessExecutionHost({ registry, worker: workerA, now });

      const pairHost = (hostId: string, root: string): string => {
        const kp = generateEd25519Pair();
        const ch = registry.initiatePairing({ hostId, label: hostId, transport: 'stdio_loopback', allowedRoots: [root] });
        registry.completePairing({
          challengeId: ch.challengeId,
          publicKeyPem: kp.publicKeyPem,
          signatureBase64: signChallenge(ch.challengePayload, kp.privateKey),
        });
        return registry.issueSessionToken(hostId, ['execute', 'artifact'], 600).token;
      };

      const tokenA = pairHost('host_alpha', rootA);
      const tokenB = pairHost('host_beta', rootB);

      // Refuse 'cursor' fail-closed.
      expectCodedError(() => {
        runner.submitOperation({
          operationId: 'op_cursor',
          orderingScope: 'worktree:wt_alpha',
          hostId: 'host_alpha',
          sessionToken: tokenA,
          fencingEpoch: 1,
          provider: 'cursor',
          worktreePath: worktreeA,
        });
      }, 'UNSUPPORTED_BACKEND');

      // Submit valid operation on host_alpha at epoch 1.
      const op1 = runner.submitOperation({
        operationId: 'op_run_1',
        orderingScope: 'worktree:wt_shared',
        hostId: 'host_alpha',
        sessionToken: tokenA,
        fencingEpoch: 1,
        provider: 'claude',
        worktreePath: worktreeA,
      });
      expect(op1.state).toBe('running');
      expect(op1.lastSeq).toBe(2);

      // Submit a second op that we will simulate as not_received on reconnect.
      const op2 = runner.submitOperation({
        operationId: 'op_run_2',
        orderingScope: 'worktree:wt_lost',
        hostId: 'host_alpha',
        sessionToken: tokenA,
        fencingEpoch: 1,
        provider: 'codex',
        worktreePath: worktreeA,
      });
      expect(op2.state).toBe('running');

      // Simulate network partition on host_alpha.
      const partition = runner.markUnreachable('host_alpha', 'Simulated link drop');
      expect(partition.transitionedOperationIds.sort()).toEqual(['op_run_1', 'op_run_2']);
      expect(runner.getOperation('op_run_1')?.state).toBe('uncertain_unreachable');
      expect(runner.getStatusSummary().unreachableCount).toBe(1);
      expect(runner.getStatusSummary().remoteInfraDeployed).toBe(false);

      // Blind mutating reassignment on the SAME orderingScope to healthy host_beta MUST be refused!
      expectCodedError(() => {
        runner.submitOperation({
          operationId: 'op_reassign_blind',
          orderingScope: 'worktree:wt_shared',
          hostId: 'host_beta',
          sessionToken: tokenB,
          fencingEpoch: 1,
          provider: 'claude',
          worktreePath: worktreeB,
          mutating: true,
        });
      }, 'HOST_UNCERTAIN_UNREACHABLE');

      // Worker continues buffering events during partition while op_run_2 was never received by worker.
      currentMs += 1000;
      workerA.recordWorkerEvent('op_run_1', 'stdout', { chunk: 'step-1' }); // seq 3
      workerA.recordWorkerEvent('op_run_1', 'completed', { exitCode: 0 }); // seq 4
      workerA.markNotReceived('op_run_2');

      // Reconnect reconciliation: feed overlapping seqs (2, 3, 4) plus duplicate seq 3 to verify deduplication!
      const recon = await runner.reconcileOnReconnect('host_alpha', (operationId, afterSeq) => {
        if (operationId === 'op_run_1') {
          const base = workerA.queryOperation(operationId, 0);
          const duplicatedEvents = [
            ...(base.events ?? []),
            ...(base.events ?? []).filter((e) => e.seq === 3),
          ];
          return { status: base.status, events: duplicatedEvents };
        }
        return workerA.queryOperation(operationId, afterSeq);
      });

      expect(recon.hostOnline).toBe(true);
      expect(recon.reconciledCount).toBe(2);
      expect(recon.replayedEventCount).toBe(2); // ONLY seq 3 and seq 4 appended!
      expect(recon.resolvedNotReceivedIds).toEqual(['op_run_2']);
      expect(recon.stillUncertainIds).toEqual([]);

      const op1After = runner.getOperation('op_run_1')!;
      expect(op1After.state).toBe('completed');
      expect(op1After.lastSeq).toBe(4);
      expect(op1After.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);

      expect(runner.getOperation('op_run_2')?.state).toBe('not_received');
      expect(runner.getStatusSummary().unreachableCount).toBe(0);

      // Now that op_run_2 is confirmed not_received, safe reassignment on worktree:wt_lost succeeds!
      const op2Retry = runner.submitOperation({
        operationId: 'op_run_2_retry',
        orderingScope: 'worktree:wt_lost',
        hostId: 'host_beta',
        sessionToken: tokenB,
        fencingEpoch: 1,
        provider: 'codex',
        worktreePath: worktreeB,
      });
      expect(op2Retry.state).toBe('running');

      // Bump fencing epoch on host_alpha -> submitting with old epoch 1 or old token fails with STALE_FENCING_EPOCH.
      const bumpedEpoch = registry.bumpFencingEpoch('host_alpha');
      expect(bumpedEpoch).toBe(2);
      const tokenAEpoch2 = registry.issueSessionToken('host_alpha', ['execute'], 600).token;
      expectCodedError(() => {
        runner.submitOperation({
          operationId: 'op_stale_epoch',
          orderingScope: 'worktree:wt_alpha',
          hostId: 'host_alpha',
          sessionToken: tokenAEpoch2,
          fencingEpoch: 1,
          provider: 'claude',
          worktreePath: worktreeA,
        });
      }, 'STALE_FENCING_EPOCH');

      // Valid epoch 2 dispatch succeeds.
      const opEpoch2 = runner.submitOperation({
        operationId: 'op_epoch_2_ok',
        orderingScope: 'worktree:wt_alpha',
        hostId: 'host_alpha',
        sessionToken: tokenAEpoch2,
        fencingEpoch: 2,
        provider: 'claude',
        worktreePath: worktreeA,
      });
      expect(opEpoch2.fencingEpoch).toBe(2);

      // Conservative 'unknown' reconnect keeps operation uncertain_unreachable and continues blocking blind reassignment.
      runner.markUnreachable('host_alpha', 'Second simulated drop');
      const unknownRecon = await runner.reconcileOnReconnect('host_alpha', () => ({
        status: 'unknown',
        error: 'Worker journal temporarily unreadable',
      }));
      expect(unknownRecon.hostOnline).toBe(false);
      expect(unknownRecon.stillUncertainIds).toEqual(['op_epoch_2_ok']);
      expect(runner.getOperation('op_epoch_2_ok')?.state).toBe('uncertain_unreachable');
      expectCodedError(() => {
        runner.submitOperation({
          operationId: 'op_blind_after_unknown',
          orderingScope: 'worktree:wt_alpha',
          hostId: 'host_beta',
          sessionToken: tokenB,
          fencingEpoch: 1,
          provider: 'claude',
          worktreePath: worktreeB,
          mutating: true,
        });
      }, 'HOST_UNCERTAIN_UNREACHABLE');

      // A2 downgrade marker remains flipped (ignoredByOlder: false) after SQLite-only host pairings.
      expect(readLatticeSchemaMarker(dir)?.ignoredByOlder).toBe(false);
    });

    it('verifies content-addressed SHA-256 artifacts, rejects tampered digests, oversized payloads, and unsafe paths', () => {
      const { db } = openTempDb();
      const registry = new HeadlessHostRegistry(db);
      const runner = new HeadlessExecutionHost({ registry, maxArtifactBytes: 1024 });

      const payload = Buffer.from('diff --git a/app.ts b/app.ts\n+export const ok = true;\n', 'utf8');
      const staged = runner.stageArtifact({
        relativePath: 'diffs/patch-001.diff',
        bytes: payload,
        mediaType: 'text/x-diff',
        kind: 'diff_snapshot',
        projectId: 'proj_demo',
      });

      const stored = runner.verifyAndStoreArtifact({
        spec: staged.spec,
        bytes: staged.bytes,
        kind: staged.kind,
        projectId: staged.projectId,
      });

      expect(stored.sha256).toBe(staged.spec.sha256);
      expect(stored.sizeBytes).toBe(payload.byteLength);
      expect(fs.readFileSync(stored.storedPath)).toEqual(payload);

      const dbRow = db.rawDb.prepare('SELECT id, sha256, size_bytes, relative_path, kind FROM artifacts WHERE id = ?').get(stored.artifactId) as
        | { id: string; sha256: string; size_bytes: number; relative_path: string; kind: string }
        | undefined;
      expect(dbRow).toEqual({
        id: stored.artifactId,
        sha256: stored.sha256,
        size_bytes: payload.byteLength,
        relative_path: 'diffs/patch-001.diff',
        kind: 'diff_snapshot',
      });

      // Tampered bytes (digest mismatch) rejected and never written to artifacts table.
      const tamperedBytes = Buffer.from(payload);
      tamperedBytes[0] = (tamperedBytes[0]! ^ 0x01) & 0xff;
      expectCodedError(() => {
        runner.verifyAndStoreArtifact({
          spec: { ...staged.spec, artifactId: 'art_tampered01' },
          bytes: tamperedBytes,
          kind: 'diff_snapshot',
        });
      }, 'ARTIFACT_DIGEST_MISMATCH');
      expect(db.rawDb.prepare('SELECT id FROM artifacts WHERE id = ?').get('art_tampered01')).toBeUndefined();

      // Oversized artifact rejected in both stageArtifact and verifyAndStoreArtifact.
      const oversized = Buffer.alloc(1025, 0x61);
      expectCodedError(() => {
        runner.stageArtifact({ relativePath: 'logs/big.log', bytes: oversized, mediaType: 'text/plain' });
      }, 'ARTIFACT_TOO_LARGE');

      expectCodedError(() => {
        runner.verifyAndStoreArtifact({
          spec: {
            artifactId: 'art_oversized01',
            relativePath: 'logs/big.log',
            sha256: crypto.createHash('sha256').update(oversized).digest('hex'),
            sizeBytes: oversized.byteLength,
            mediaType: 'text/plain',
          },
          bytes: oversized,
        });
      }, 'ARTIFACT_TOO_LARGE');

      // Unsafe relative paths rejected.
      for (const badRel of ['../escape.txt', '.env', 'data/page.key', 'voice/hermes-key.json', '.git/hooks/post-checkout']) {
        expect(() => runner.stageArtifact({
          relativePath: badRel,
          bytes: Buffer.from('x'),
          mediaType: 'text/plain',
        })).toThrow(HeadlessHostAllowlistError);
      }

      expect(HeadlessExecutionHostError).toBeDefined();
      expect(HeadlessHostRegistryError).toBeDefined();
    });
  });

  describe('Plain-Node CLI entrypoint & static import-boundary guards', () => {
    it('guards auto-start on import, prints sanitized --capabilities JSON, and refuses unknown flags cleanly', () => {
      expect(isHeadlessHostMain('/some/other/script.js', import.meta.url)).toBe(false);

      const allowedRoot = makeTempDir('lattice-cli-root-');
      let out = '';
      let err = '';
      const code = runHeadlessHostCli(['--capabilities', '--allowed-root', allowedRoot], {
        stdout: (s) => { out += s; },
        stderr: (s) => { err += s; },
      });
      expect(code).toBe(0);
      expect(err).toBe('');

      const parsed = JSON.parse(out) as {
        protocolVersion: number;
        platform: string;
        providers: string[];
        supportsWorktrees: boolean;
        supportsJobCustody: boolean;
        allowedRoots: string[];
      };
      expect(parsed.protocolVersion).toBe(1);
      expect(['win32', 'darwin', 'linux']).toContain(parsed.platform);
      expect(parsed.providers).not.toContain('cursor');
      expect(parsed.allowedRoots).toHaveLength(1);
      expect(out).not.toMatch(/token|privateKey|secret/i);

      // Unknown flag refused cleanly with exit code 2.
      let errUnknown = '';
      const badCode = runHeadlessHostCli(['--definitely-unknown-flag'], {
        stdout: () => {},
        stderr: (s) => { errUnknown += s; },
      });
      expect(badCode).toBe(2);
      expect(errUnknown).toContain('Unknown flag');

      // Node < 22 refused cleanly with exit code 1.
      let errNode = '';
      const oldNodeCode = runHeadlessHostCli(['--capabilities'], {
        stdout: () => {},
        stderr: (s) => { errNode += s; },
        nodeVersion: '20.11.0',
      });
      expect(oldNodeCode).toBe(1);
      expect(errNode).toContain('Node.js >= 22');
    });

    it('contains ZERO electron imports and ZERO forbidden legacy daemon references across server/headless-host/ and server/runtime-host/', () => {
      const thisDir = path.dirname(fileURLToPath(import.meta.url));
      const serverDir = path.resolve(thisDir, '..');
      const scanDirs = [
        path.join(serverDir, 'headless-host'),
        path.join(serverDir, 'runtime-host'),
      ];

      const collectTsFiles = (dir: string): string[] => {
        const files: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            files.push(...collectTsFiles(full));
          } else if (entry.isFile() && entry.name.endsWith('.ts')) {
            files.push(full);
          }
        }
        return files;
      };

      const electronPkg = ['elec', 'tron'].join('');
      const bannedLegacyName = ['orc', 'ad'].join('');
      const electronImportRe = new RegExp(`\\b(?:from\\s+['"]${electronPkg}['"]|require\\(\\s*['"]${electronPkg}['"]\\s*\\)|import\\(\\s*['"]${electronPkg}['"]\\s*\\))`);
      const bannedLegacyRe = new RegExp(bannedLegacyName, 'i');

      let scannedCount = 0;
      for (const dir of scanDirs) {
        const tsFiles = collectTsFiles(dir);
        expect(tsFiles.length).toBeGreaterThan(0);
        for (const file of tsFiles) {
          const src = fs.readFileSync(file, 'utf8');
          expect(src, `${file} must not import ${electronPkg}`).not.toMatch(electronImportRe);
          expect(src, `${file} must not reference banned legacy daemon name`).not.toMatch(bannedLegacyRe);
          scannedCount += 1;
        }
      }
      expect(scannedCount).toBeGreaterThanOrEqual(6);
    });
  });
});
