import crypto, { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Room, RoomDelivery, RoomMessage } from '../../shared/rooms.js';
import { ComputeAllocationManager, FixtureComputeProvider } from '../compute/index.js';
import { HeadlessHostRegistry } from '../headless-host/index.js';
import { gitExecutable } from '../lib/git-safety.js';
import { RevisionReviewStore } from '../orchestration/revision-reviews.js';
import { buildRoomShadowSnapshot } from '../orchestration/rooms-shadow-adapter.js';
import type { LegacyRoomsStateLike } from '../orchestration/rooms-sqlite.js';
import { createAppHumanOwnerVerifier, OrchestrationV2Facade } from '../orchestration/v2/index.js';
import { WorktreePrepPool } from '../orchestration/worktree-pool.js';
import { WorktreeService } from '../orchestration/worktrees.js';
import {
  LATTICE_SCHEMA_VERSION,
  readLatticeSchemaMarker,
  writeLatticeSchemaMarker,
} from './data-schema.js';
import { LatticeClientError, LatticeDbClient } from './lattice-client.js';
import { LatticeDb, LatticeDbError } from './lattice-db.js';
import { LatticePersistenceOwner } from './persistence-owner.js';

interface BuildIdentityApi {
  readSchemaStates: (dataDir: string) => Array<{ store: string; version?: number; minReader?: number; ignoredByOlder?: boolean; problem?: string }>;
  rollbackCompat: (
    states: Array<{ store: string; version?: number; minReader?: number; ignoredByOlder?: boolean; problem?: string }>,
    target: { dataSchemas?: Record<string, { reads: number }> } | undefined,
  ) => { ok: boolean; problems: string[]; fine: string[] };
}

const tempDirs: string[] = [];
const openOwners: LatticePersistenceOwner[] = [];
const openDbs: LatticeDb[] = [];
const openClients: LatticeDbClient[] = [];
const spawnedChildren: ChildProcess[] = [];

const BASE_TIME_MS = Date.parse('2026-12-04T15:00:00.000Z');
const APPROVAL_TOKEN = 'test-act-b-owner-approval-token-9876';

function makeTmpDir(prefix = 'lattice-persistence-owner-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackOwner(owner: LatticePersistenceOwner): LatticePersistenceOwner {
  openOwners.push(owner);
  return owner;
}

function trackDb(db: LatticeDb): LatticeDb {
  openDbs.push(db);
  return db;
}

function trackClient(client: LatticeDbClient): LatticeDbClient {
  openClients.push(client);
  return client;
}

async function loadBuildIdentity(): Promise<BuildIdentityApi> {
  const url = new URL('../../scripts/build-identity.mjs', import.meta.url).href;
  return (await import(/* @vite-ignore */ url)) as BuildIdentityApi;
}

function runGit(cwd: string, args: string[]): string {
  const exe = gitExecutable();
  if (!exe) throw new Error('git executable not available for test fixture');
  const res = spawnSync(exe, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function initTempGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Unified Owner Repo\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const answer = 42;\n', 'utf8');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'initial commit']);
}

function makeSampleRoomsState(): LegacyRoomsStateLike {
  const createdAt = new Date(BASE_TIME_MS).toISOString();
  const room: Room = {
    id: 'room_actb_1',
    title: 'Unified Persistence Room',
    cwd: 'C:/workspace/lattice-demo',
    projectId: 'proj_actb',
    floor: 'open',
    ordering: 'concurrent',
    revision: 1,
    defaultRecipients: ['p_alpha'],
    createdAt,
    updatedAt: createdAt,
    participants: [
      {
        id: 'p_alpha',
        handle: 'alpha',
        label: 'Alpha',
        provider: 'claude',
        sessionId: 'sess_alpha_1',
        cursor: 1,
        addedAt: createdAt,
      },
    ],
  };
  const message: RoomMessage = {
    roomId: room.id,
    seq: 1,
    author: 'user',
    text: '@alpha check persistence owner health',
    recipients: ['p_alpha'],
    at: createdAt,
  };
  const delivery: RoomDelivery = {
    id: 'deliv_actb_1',
    roomId: room.id,
    messageSeq: 1,
    participantId: 'p_alpha',
    sessionId: 'sess_alpha_1',
    key: 'room_actb_1:1:p_alpha',
    state: 'finished',
    createdAt,
    updatedAt: createdAt,
  };
  return {
    schemaVersion: 1,
    rooms: [room],
    messages: [message],
    deliveries: [delivery],
    nextSeq: { [room.id]: 2 },
  };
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

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function expectLatticeErrorCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LatticeDbError);
  expect((caught as LatticeDbError).code).toBe(code);
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop()!;
    try { child.kill('SIGKILL'); } catch {}
  }
  while (openClients.length > 0) {
    try { await openClients.pop()!.close(); } catch {}
  }
  while (openOwners.length > 0) {
    try { await openOwners.pop()!.close(); } catch {}
  }
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('LatticePersistenceOwner (Track B — Unified SQLite Persistence Owner)', () => {
  it('runs all 5 consumers (shadowDb, orchestrationV2, worktreePool/revisionReviews, headlessHost, compute) concurrently on one owner with zero WRITER_LOCKED and preserves rollback safety', async () => {
    const baseDir = makeTmpDir('lattice-actb-all5-');
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-main');
    const allowedRoot = path.join(baseDir, 'allowed-root');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(allowedRoot, { recursive: true });
    initTempGitRepo(repoDir);

    const now = () => new Date(BASE_TIME_MS);
    const nowIso = now().toISOString();
    const owner = trackOwner(await LatticePersistenceOwner.open(dataDir, { now }));

    expect(owner.authoritativeStore).toBe('legacy-json');
    expect(owner.isOpen).toBe(true);
    expect(owner.readOnly).toBe(false);
    expect(owner.schemaTooNew).toBe(false);
    expect(owner.schemaVersion).toBe(LATTICE_SCHEMA_VERSION);
    expect(owner.lockEndpoint).toBeDefined();

    // Seed shared prerequisite rows needed by orchestrationV2 and revision reviews.
    owner.db.transaction((raw) => {
      raw
        .prepare(
          `INSERT INTO agents(
            id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
            preferred_provider, status, config_version, created_at, updated_at
          ) VALUES (?, ?, ?, 210, 'Coordinator', '{"role":"edit","policy":"workspace","network":"off"}',
            'standard', 'claude', 'active', 1, ?, ?)`,
        )
        .run('agent_coord', 'coord', 'Coordinator', nowIso, nowIso);
      raw
        .prepare(
          `INSERT INTO conversations(
            id, project_id, kind, title, participant_agent_ids_json, open_floor, revision,
            stopped_through_seq, last_seq, created_at, updated_at
          ) VALUES ('conv_actb', 'proj_actb', 'room', 'Track B Coordination', '["agent_coord"]', 1, 0, 0, 0, ?, ?)`,
        )
        .run(nowIso, nowIso);
    });

    // Register all 5 consumers on the single owner.
    owner.registerConsumer('shadowDb');
    owner.registerConsumer('orchestrationV2');
    owner.registerConsumer('worktreePool');
    owner.registerConsumer('headlessHost');
    owner.registerConsumer('compute');

    expect(owner.activeConsumers()).toEqual([
      'compute',
      'headlessHost',
      'orchestrationV2',
      'shadowDb',
      'worktreePool',
    ]);

    const verifyHumanOwner = createAppHumanOwnerVerifier({
      expectedApprovalToken: () => APPROVAL_TOKEN,
      expectedOwnerId: 'owner_robin',
    });

    // Instantiate all 4 Track C-F services atop owner.db alongside owner.roomsShadow.
    const orchestration = new OrchestrationV2Facade({
      db: owner.db,
      verifyHumanOwner,
      now,
    });
    const worktrees = new WorktreeService({ root: wtRoot });
    const worktreePool = new WorktreePrepPool(owner.db, worktrees, {
      repositories: { 'repo-main': repoDir },
      now,
    });
    const revisionReviews = new RevisionReviewStore(owner.db, {
      verifyHumanOwner,
      reviewService: orchestration.reviews,
      routingAdapter: orchestration.createReviewFindingRoutingAdapter(),
      now,
    });
    const headlessHosts = new HeadlessHostRegistry(owner.db, {
      now,
      challengeTtlSeconds: 60,
    });
    const computeManager = new ComputeAllocationManager(owner.db, {
      enabled: true,
      now,
      verifyOwnerApproval: (id) => id === APPROVAL_TOKEN,
    });

    const roomsSnapshot = buildRoomShadowSnapshot(makeSampleRoomsState());
    const keyPair = generateEd25519Pair();

    // Execute all 5 consumers concurrently on the single owner!
    const [shadowResult, orchResult, worktreeResult, headlessResult, computeResult] = await Promise.all([
      // 1. shadowDb rooms mirror + read-only semantic compare
      Promise.resolve().then(() => {
        const first = owner.mirrorRooms(roomsSnapshot);
        const second = owner.mirrorRooms(roomsSnapshot);
        const cmp = owner.compareRooms(roomsSnapshot);
        return { first, second, cmp };
      }),
      // 2. Track C: OrchestrationV2Facade (run + task)
      Promise.resolve().then(() => {
        const run = orchestration.runs.createRun({
          id: 'run_actb_1',
          projectId: 'proj_actb',
          conversationId: 'conv_actb',
          coordinatorAgentId: 'agent_coord',
          title: 'Unified SQLite Owner Validation Run',
          initialStatus: 'running',
          nowMs: BASE_TIME_MS,
        });
        const task = orchestration.runs.createTask({
          id: 'task_actb_1',
          runId: run.id,
          projectId: 'proj_actb',
          title: 'Verify concurrent SQLite access',
          description: 'Confirm zero WRITER_LOCKED across all 5 tracks',
          nowMs: BASE_TIME_MS,
        });
        return { run, task };
      }),
      // 3. Track D: WorktreePrepPool + RevisionReviewStore
      (async () => {
        const warmed = await worktreePool.warmPool({ repositoryKey: 'repo-main', count: 1 });
        const review = revisionReviews.createReview({
          id: 'rev_actb_1',
          projectId: 'proj_actb',
          reviewerAgentId: 'agent_coord',
          targetRef: 'main',
          verdict: 'pending',
        });
        const annotation = revisionReviews.createAnnotation({
          id: 'ann_actb_1',
          reviewId: review.id,
          projectId: 'proj_actb',
          repositoryKey: 'repo-main',
          revisionRef: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
          filePath: 'index.ts',
          side: 'after',
          startLine: 1,
          endLine: 1,
          lineText: 'export const answer = 42;',
          body: 'Confirmed single-owner SQLite write.',
          authorKind: 'agent',
          authorId: 'agent_coord',
        });
        return { warmed, review, annotation };
      })(),
      // 4. Track E: HeadlessHostRegistry Ed25519 pairing + capability token
      Promise.resolve().then(() => {
        const challenge = headlessHosts.initiatePairing({
          hostId: 'host_actb01',
          label: 'Track B Stand-In Host',
          transport: 'stdio_loopback',
          allowedRoots: [allowedRoot],
        });
        const pairing = headlessHosts.completePairing({
          challengeId: challenge.challengeId,
          publicKeyPem: keyPair.publicKeyPem,
          signatureBase64: signChallenge(challenge.challengePayload, keyPair.privateKey),
        });
        const issued = headlessHosts.issueSessionToken('host_actb01', ['execute:turn'], 300);
        const verified = headlessHosts.verifySessionToken(issued.token, 'execute:turn');
        return { pairing, verified };
      }),
      // 5. Track F: ComputeAllocationManager + FixtureComputeProvider
      (async () => {
        await computeManager.registerProvider(new FixtureComputeProvider({
          driverId: 'fixture-actb',
          usdPerHour: 1.0,
          maxTtlSeconds: 3600,
        }));
        await computeManager.reconcileOnStartup();
        const preview = await computeManager.previewLease({
          projectId: 'proj_actb',
          driverId: 'fixture-actb',
          ttlSeconds: 600,
          budgetCapUsd: 1.0,
        });
        const alloc = await computeManager.provisionAllocation({
          projectId: 'proj_actb',
          driverId: 'fixture-actb',
          ownerApprovalId: APPROVAL_TOKEN,
          ttlSeconds: 600,
          budgetCapUsd: 1.0,
          approvalProposalToken: preview.approvalProposalToken,
        });
        const job = await computeManager.submitJob(alloc.id, {
          operationId: 'op_actb_job_1',
          command: 'python',
          args: ['run.py'],
          files: [{ relativePath: 'run.py', sha256: sha256Of('print("ok")\n'), sizeBytes: 12 }],
          timeoutSeconds: 60,
        });
        const artifacts = await computeManager.pullArtifacts(alloc.id, 'op_actb_job_1');
        return { alloc, job, artifacts };
      })(),
    ]);

    // Verify all 5 consumers succeeded cleanly.
    expect(shadowResult.first).toEqual({ mirrored: true });
    expect(shadowResult.second).toEqual({ mirrored: true });
    expect(shadowResult.cmp.equivalent).toBe(true);
    expect(orchResult.run.id).toBe('run_actb_1');
    expect(orchResult.task.id).toBe('task_actb_1');
    expect(worktreeResult.warmed.prepared).toHaveLength(1);
    expect(worktreeResult.review.id).toBe('rev_actb_1');
    expect(worktreeResult.annotation.id).toBe('ann_actb_1');
    expect(headlessResult.pairing.status).toBe('paired');
    expect(headlessResult.verified.hostId).toBe('host_actb01');
    expect(computeResult.alloc.state).toBe('ready');
    expect(computeResult.job.exitCode).toBe(0);
    expect(computeResult.artifacts).toHaveLength(1);

    // Checkpoint and health snapshot check.
    const ckpt = owner.checkpoint('PASSIVE');
    expect(ckpt.busy).toBe(0);

    const health = owner.health();
    expect(health).toMatchObject({
      ok: true,
      isOpen: true,
      schemaVersion: LATTICE_SCHEMA_VERSION,
      readOnly: false,
      schemaTooNew: false,
      ownerMode: 'unified-single-owner',
      authoritativeStore: 'legacy-json',
      activeConsumers: ['compute', 'headlessHost', 'orchestrationV2', 'shadowDb', 'worktreePool'],
    });
    expect(health.roomsShadow.mirrorCount).toBe(1);
    expect(health.roomsShadow.skipCount).toBe(1);
    expect(health.roomsShadow.errorCount).toBe(0);
    expect(health.roomsShadow.lastRoomsCount).toBe(1);
    expect(health.roomsShadow.lastMessagesCount).toBe(1);

    // A2 downgrade marker invariant: shadow rooms mirror alone keeps ignoredByOlder: true,
    // and once SQLite-only features (orchestration_v2, headless_host, compute_allocations) write,
    // markSqliteOnlyFeatureWritten flips ignoredByOlder to false before commit so older builds cannot roll back unsafely.
    const marker = readLatticeSchemaMarker(dataDir);
    expect(marker).toBeDefined();
    expect(marker?.version).toBe(LATTICE_SCHEMA_VERSION);
    expect(marker?.ignoredByOlder).toBe(false);
    expect(marker?.sqliteOnlyFeatures).toEqual(expect.arrayContaining(['orchestration_v2', 'headless_host', 'compute_allocations']));

    const buildId = await loadBuildIdentity();
    const olderBuild = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 } } };
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dataDir), olderBuild).ok).toBe(false);
    // A build declaring lattice >= LATTICE_SCHEMA_VERSION still passes compatibility.
    const currentBuild = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: LATTICE_SCHEMA_VERSION } } };
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dataDir), currentBuild).ok).toBe(true);

    // Close idempotently (even concurrently) and reopen to verify full persistence across restarts.
    await Promise.all([owner.close(), owner.close()]);
    expect(owner.isOpen).toBe(false);
    expect(owner.health().ok).toBe(false);
    expect(owner.health().isOpen).toBe(false);
    expect(owner.health().activeConsumers).toEqual([]);

    const reopened = trackOwner(await LatticePersistenceOwner.open(dataDir, { now }));
    expect(reopened.compareRooms(roomsSnapshot).equivalent).toBe(true);
    expect((reopened.db.rawDb.prepare("SELECT COUNT(*) AS n FROM runs WHERE id = 'run_actb_1'").get() as { n: number }).n).toBe(1);
    expect((reopened.db.rawDb.prepare("SELECT COUNT(*) AS n FROM worktree_pool_entries").get() as { n: number }).n).toBe(1);
    expect((reopened.db.rawDb.prepare("SELECT COUNT(*) AS n FROM host_pairings WHERE host_id = 'host_actb01'").get() as { n: number }).n).toBe(1);
    expect((reopened.db.rawDb.prepare("SELECT COUNT(*) AS n FROM compute_allocations WHERE id = ?").get(computeResult.alloc.id) as { n: number }).n).toBe(1);
    await reopened.close();
  });

  it('strictly rejects second LatticePersistenceOwner, direct LatticeDb.open, worker LatticeDbClient.open, and external process opens with WRITER_LOCKED until closed', async () => {
    const dir = makeTmpDir('lattice-actb-lock-');
    const owner = trackOwner(await LatticePersistenceOwner.open(dir));

    owner.db.transaction((raw) => {
      raw.prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('actb_lock_test', 'persisted')").run();
    });

    // 1. Second LatticePersistenceOwner.open(dir) rejects with WRITER_LOCKED.
    await expect(LatticePersistenceOwner.open(dir)).rejects.toMatchObject({
      name: 'LatticeDbError',
      code: 'WRITER_LOCKED',
    });

    // 2. Direct LatticeDb.open(dir) throws with WRITER_LOCKED.
    expectLatticeErrorCode(() => LatticeDb.open(dir), 'WRITER_LOCKED');

    // 3. Worker LatticeDbClient.open(dir) rejects with WRITER_LOCKED.
    let workerErr: unknown;
    try {
      const client = await LatticeDbClient.open(dir, { timeoutMs: 10_000 });
      trackClient(client);
    } catch (err) {
      workerErr = err;
    }
    expect(workerErr).toBeInstanceOf(LatticeClientError);
    expect((workerErr as LatticeClientError).code).toBe('WRITER_LOCKED');

    // 4. Separate OS child process calling LatticeDb.open(dir) also fails deterministically with WRITER_LOCKED.
    const probeScript = path.join(makeTmpDir('lattice-actb-probe-'), 'child-open.mjs');
    const latticeDbUrl = pathToFileURL(path.resolve(__dirname, 'lattice-db.ts')).href;
    fs.writeFileSync(
      probeScript,
      [
        "import { registerHooks } from 'node:module';",
        "registerHooks({ resolve(s, c, next) { if (!/^\\.\\.?\\/.*\\.js$/.test(s)) return next(s, c); try { return next(s.slice(0, -3) + '.ts', c); } catch { return next(s, c); } } });",
        `const { LatticeDb } = await import(${JSON.stringify(latticeDbUrl)});`,
        'try {',
        '  const db = LatticeDb.open(process.argv[2]);',
        '  db.close();',
        "  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');",
        '} catch (err) {',
        "  process.stdout.write(JSON.stringify({ ok: false, code: err?.code ?? 'ERR' }) + '\\n');",
        '}',
      ].join('\n'),
      'utf8',
    );
    const childResult = await new Promise<{ ok: boolean; code?: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', probeScript, dir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      spawnedChildren.push(child);
      let stdout = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error('Child open probe timed out'));
      }, 10_000);
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('exit', () => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(stdout.trim().split('\n').pop() || '{}') as { ok: boolean; code?: string });
        } catch (parseErr) {
          reject(parseErr);
        }
      });
    });
    expect(childResult).toEqual({ ok: false, code: 'WRITER_LOCKED' });

    // Clean release: after owner.close(), all three opener styles succeed and persisted data is intact.
    await owner.close();
    const lockPath = path.join(dir, 'lattice', 'lattice.writer.lock');
    expect(fs.existsSync(lockPath)).toBe(false);

    const directDb = trackDb(LatticeDb.open(dir));
    expect((directDb.rawDb.prepare("SELECT value FROM metadata WHERE key = 'actb_lock_test'").get() as { value: string }).value).toBe('persisted');
    directDb.close();

    const workerClient = trackClient(await LatticeDbClient.open(dir, { timeoutMs: 10_000 }));
    const workerHealth = await workerClient.health();
    expect(workerHealth.isOpen).toBe(true);
    await workerClient.close();

    const reopenedOwner = trackOwner(await LatticePersistenceOwner.open(dir));
    expect((reopenedOwner.db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'actb_lock_test'").get() as { value: string }).value).toBe('persisted');
    await reopenedOwner.close();

    // Deterministic mutual exclusion in both directions + concurrent LatticePersistenceOwner.open race:
    // 1. Owner A holds lock -> Owner B deterministically rejected with WRITER_LOCKED.
    const heldA = trackOwner(await LatticePersistenceOwner.open(dir));
    await expect(LatticePersistenceOwner.open(dir)).rejects.toMatchObject({ name: 'LatticeDbError', code: 'WRITER_LOCKED' });
    await heldA.close();
    // 2. After A releases, Owner B opens cleanly -> a subsequent Owner C is rejected with WRITER_LOCKED.
    const heldB = trackOwner(await LatticePersistenceOwner.open(dir));
    await expect(LatticePersistenceOwner.open(dir)).rejects.toMatchObject({ name: 'LatticeDbError', code: 'WRITER_LOCKED' });
    await heldB.close();
    // 3. Concurrent race between two LatticePersistenceOwner.open calls: strictly one wins, one gets WRITER_LOCKED.
    const [r1, r2] = await Promise.allSettled([
      LatticePersistenceOwner.open(dir),
      LatticePersistenceOwner.open(dir),
    ]);
    const fulfilled = [r1, r2].filter((r): r is PromiseFulfilledResult<LatticePersistenceOwner> => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ name: 'LatticeDbError', code: 'WRITER_LOCKED' });
    await trackOwner(fulfilled[0]!.value).close();
  });

  it('fails closed in readOnly and schemaTooNew modes (both schema.json and PRAGMA user_version) without holding writer locks', async () => {
    const roomsSnapshot = buildRoomShadowSnapshot(makeSampleRoomsState());

    // 1. Explicit readOnly: true opens without acquiring writer locks (concurrent writer still allowed).
    const dirRo = makeTmpDir('lattice-actb-ro-');
    const seedOwner = trackOwner(await LatticePersistenceOwner.open(dirRo));
    expect(seedOwner.mirrorRooms(roomsSnapshot)).toEqual({ mirrored: true });
    await seedOwner.close();

    const roOwner = trackOwner(await LatticePersistenceOwner.open(dirRo, { readOnly: true }));
    expect(roOwner.readOnly).toBe(true);
    expect(roOwner.schemaTooNew).toBe(false);
    expect(roOwner.lockEndpoint).toBeUndefined();
    expect(fs.existsSync(path.join(dirRo, 'lattice', 'lattice.writer.lock'))).toBe(false);
    expect(roOwner.health()).toMatchObject({
      ok: true,
      isOpen: true,
      readOnly: true,
      schemaTooNew: false,
      ownerMode: 'unified-single-owner',
      authoritativeStore: 'legacy-json',
    });
    expect(roOwner.compareRooms(roomsSnapshot).equivalent).toBe(true);
    expect(roOwner.mirrorRooms(roomsSnapshot)).toMatchObject({ mirrored: false, error: expect.stringMatching(/read-only/i) });
    expectLatticeErrorCode(() => roOwner.checkpoint(), 'READ_ONLY');
    expectLatticeErrorCode(() => roOwner.db.transaction(() => 1), 'READ_ONLY');

    // Because readOnly owner holds no writer lock, a separate writable LatticeDb can still open cleanly.
    const concurrentWriter = trackDb(LatticeDb.open(dirRo));
    concurrentWriter.close();
    await roOwner.close();

    // 2. schemaTooNew via schema.json minReader > LATTICE_SCHEMA_VERSION: opens read-only with zero writer lock.
    const futureVersion = LATTICE_SCHEMA_VERSION + 1;
    const dirMarkerNew = makeTmpDir('lattice-actb-marker-new-');
    const initMarker = trackOwner(await LatticePersistenceOwner.open(dirMarkerNew));
    await initMarker.close();
    writeLatticeSchemaMarker(dirMarkerNew, {
      store: 'lattice',
      version: futureVersion,
      minReader: futureVersion,
      ignoredByOlder: false,
      writtenAt: '2026-12-04T15:00:00.000Z',
    });

    const markerNewOwner = trackOwner(await LatticePersistenceOwner.open(dirMarkerNew));
    expect(markerNewOwner.readOnly).toBe(true);
    expect(markerNewOwner.schemaTooNew).toBe(true);
    expect(markerNewOwner.lockEndpoint).toBeUndefined();
    expect(fs.existsSync(path.join(dirMarkerNew, 'lattice', 'lattice.writer.lock'))).toBe(false);
    expect(markerNewOwner.health()).toMatchObject({
      ok: false,
      isOpen: true,
      readOnly: true,
      schemaTooNew: true,
    });
    expectLatticeErrorCode(() => markerNewOwner.checkpoint(), 'SCHEMA_TOO_NEW');
    expectLatticeErrorCode(() => markerNewOwner.db.transaction(() => 1), 'SCHEMA_TOO_NEW');
    expect(markerNewOwner.mirrorRooms(roomsSnapshot)).toMatchObject({ mirrored: false, error: expect.stringMatching(/read-only/i) });
    await markerNewOwner.close();

    // 3. schemaTooNew via SQLite PRAGMA user_version > LATTICE_SCHEMA_VERSION (even when schema.json is v4):
    //    must release the writer lock immediately after detecting schemaTooNew.
    const dirUserVerNew = makeTmpDir('lattice-actb-userver-new-');
    const initUserVer = trackOwner(await LatticePersistenceOwner.open(dirUserVerNew));
    initUserVer.db.rawDb.exec(`PRAGMA user_version = ${futureVersion};`);
    await initUserVer.close();

    const userVerNewOwner = trackOwner(await LatticePersistenceOwner.open(dirUserVerNew));
    expect(userVerNewOwner.readOnly).toBe(true);
    expect(userVerNewOwner.schemaTooNew).toBe(true);
    expect(userVerNewOwner.schemaVersion).toBe(futureVersion);
    expect(userVerNewOwner.lockEndpoint).toBeUndefined();
    expect(fs.existsSync(path.join(dirUserVerNew, 'lattice', 'lattice.writer.lock'))).toBe(false);
    expect(userVerNewOwner.health().ok).toBe(false);
    expectLatticeErrorCode(() => userVerNewOwner.db.transaction(() => 1), 'SCHEMA_TOO_NEW');
    await userVerNewOwner.close();
  });

  it('isolates rooms mirror failures, enforces closed/path guards, tracks consumers, and cleans up locks on open failure', async () => {
    // 1. Path guards fail closed before touching filesystem or locks.
    await expect(LatticePersistenceOwner.open('relative/path')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(LatticePersistenceOwner.open('\\\\server\\share\\lattice')).rejects.toMatchObject({ code: 'INVALID_PATH' });

    // 2. Failed open during migration releases both OS and sync writer locks cleanly.
    const dirFail = makeTmpDir('lattice-actb-open-fail-');
    await expect(
      LatticePersistenceOwner.open(dirFail, {
        onBeforeMigrationCommit: (version) => {
          if (version === 1) throw new Error('Injected open migration crash');
        },
      }),
    ).rejects.toMatchObject({ code: 'MIGRATION_FAILED' });
    expect(fs.existsSync(path.join(dirFail, 'lattice', 'lattice.writer.lock'))).toBe(false);

    // Next open succeeds cleanly after failed open cleanup.
    const errors: string[] = [];
    let shouldThrow = true;
    const owner = trackOwner(await LatticePersistenceOwner.open(dirFail, {
      onRoomsShadowError: (msg) => errors.push(msg),
      beforeRoomsMirror: () => {
        if (shouldThrow) {
          throw new Error('Injected mirror failure with secret sk-ant-api03-secretvalue1234567890');
        }
      },
    }));

    // Consumer registration/unregistration validation.
    expect(() => owner.registerConsumer('   ')).toThrow(/non-empty/i);
    owner.registerConsumer('shadowDb');
    owner.registerConsumer('compute');
    expect(owner.activeConsumers()).toEqual(['compute', 'shadowDb']);
    owner.unregisterConsumer('compute');
    expect(owner.activeConsumers()).toEqual(['shadowDb']);

    // mirrorRooms NEVER throws and redacts secrets in error reporting.
    const roomsSnapshot = buildRoomShadowSnapshot(makeSampleRoomsState());
    const failedMirror = owner.mirrorRooms(roomsSnapshot);
    expect(failedMirror.mirrored).toBe(false);
    expect(failedMirror.error).toBeDefined();
    expect(failedMirror.error).not.toContain('sk-ant-api03-secretvalue');
    expect(errors).toHaveLength(1);
    expect(owner.health().roomsShadow.errorCount).toBe(1);

    shouldThrow = false;
    expect(owner.mirrorRooms(roomsSnapshot)).toEqual({ mirrored: true });
    expect(owner.health().roomsShadow.mirrorCount).toBe(1);

    // Closed-state guards.
    await owner.close();
    expect(owner.mirrorRooms(roomsSnapshot)).toMatchObject({ mirrored: false, error: expect.stringMatching(/closed/i) });
    expectLatticeErrorCode(() => owner.compareRooms(roomsSnapshot), 'CLOSED');
    expectLatticeErrorCode(() => owner.checkpoint(), 'CLOSED');
  });
});
