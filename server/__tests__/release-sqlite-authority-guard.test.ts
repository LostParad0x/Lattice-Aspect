import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { createHash, randomUUID } from 'node:crypto';
import { createContext } from '../app.js';
import { loadConfig } from '../config.js';
import { LatticeDb } from '../db/lattice-db.js';
import { deterministicLegacyExecId } from '../db/shadow-import.js';
import { appPid, calls, endStages, makeStage, nextBuild, openApp, restartArgs, runRelease, snapshots } from './release-standin.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import { buildIdOf, MANIFEST_FILE, treeHash } from '../../scripts/build-identity.mjs';

const REPO_ROOT = path.resolve(__dirname, '../..');
const RELEASE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'release.mjs');

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = tmpDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function makeIsolatedReleaseWorld() {
  const root = makeTemp('aos-o4-release-');
  const home = path.join(root, 'home');
  const localAppData = path.join(home, 'AppData', 'Local');
  const appData = path.join(home, 'AppData', 'Roaming');
  const fakeRepo = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  const backupsDir = path.join(root, 'backups');
  const installDir = path.join(root, 'install');
  const snapshotDir = path.join(backupsDir, 'snap-pre-cutover');

  for (const d of [
    home,
    localAppData,
    appData,
    path.join(fakeRepo, 'dist', 'server', 'server', 'orchestration'),
    path.join(fakeRepo, 'dist', 'server', 'shared'),
    path.join(dataDir, 'orchestration'),
    path.join(dataDir, 'lattice'),
    backupsDir,
    installDir,
    path.join(snapshotDir, 'dist-before', 'server', 'server', 'orchestration'),
    path.join(snapshotDir, 'dist-before', 'server', 'shared'),
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  fs.writeFileSync(path.join(fakeRepo, 'package.json'), JSON.stringify({ name: 'agentic-os', version: '0.1.0' }), 'utf8');
  fs.writeFileSync(path.join(fakeRepo, 'dist', 'server', 'server', 'orchestration', 'store.js'), 'export const ORCH_SCHEMA = 7;\n', 'utf8');
  fs.writeFileSync(path.join(fakeRepo, 'dist', 'server', 'shared', 'access.js'), 'export const ACCESS_CONTRACT = 11;\n', 'utf8');
  fs.writeFileSync(path.join(snapshotDir, 'dist-before', 'server', 'server', 'orchestration', 'store.js'), 'export const ORCH_SCHEMA = 7;\n', 'utf8');
  fs.writeFileSync(path.join(snapshotDir, 'dist-before', 'server', 'shared', 'access.js'), 'export const ACCESS_CONTRACT = 11;\n', 'utf8');

  const runRelease = (args: string[]) => {
    const res = spawnSync(
      process.execPath,
      [
        RELEASE_SCRIPT,
        ...args,
        '--channel',
        'v2',
        '--repo',
        fakeRepo,
        '--data',
        dataDir,
        '--backups',
        backupsDir,
        '--install-dir',
        installDir,
        '--port',
        '59987',
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
        env: {
          ...process.env,
          USERPROFILE: home,
          HOME: home,
          LOCALAPPDATA: localAppData,
          APPDATA: appData,
          LATTICE_INSTALL_CHANNEL: 'v2',
        },
      },
    );
    return {
      status: res.status,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      error: res.error,
    };
  };

  return { root, fakeRepo, dataDir, backupsDir, snapshotDir, runRelease };
}

function writeSqliteOrchestrationState(dbPath: string, state: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
      'agents_store:orchestration_state',
      JSON.stringify(state),
    );
  } finally {
    db.close();
  }
}

type History = 'retained' | 'orphan' | 'recreated' | 'ordinary';
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

function recoveryBuild(dist: string, options: { corrected?: boolean; reads?: number; dirty?: boolean } = {}) {
  // The stand-in identifies the reviewed source, with a real content digest for its own miniature dist.
  const agents = path.join(dist, 'server/server/agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(dist, 'server/shared/access.js'), 'export const ACCESS_CONTRACT = 11;\n');
  fs.writeFileSync(path.join(agents, 'registry-export.js'), options.corrected ? 'export const PRESERVES_MANAGED_MEMBERSHIP = true;\n' : '// earlier exporter\n');
  const content = treeHash(dist, (rel: string) => rel === MANIFEST_FILE);
  const body = {
    manifestVersion: 1, stamp: 'b'.repeat(64), builtAt: new Date().toISOString(),
    source: options.corrected ? { clean: true, fingerprint: 'c'.repeat(64) } : {
      clean: !options.dirty, commit: '5133341fbf5c9380c6307b8c9a5152101b806c92',
      fingerprint: '652d25adcd46a8b97309437fb8ce2e0fdd6667a5a769ff5a3fa678a00a6fc6aa',
    },
    artifacts: [{ name: 'dist', sha256: content.hash, bytes: content.bytes }],
    dataSchemas: { lattice: { reads: options.reads ?? 7 } },
  };
  const manifest = { ...body, buildId: buildIdOf(body) };
  fs.writeFileSync(path.join(dist, MANIFEST_FILE), JSON.stringify(manifest));
  return manifest;
}

async function cutOver(dataDir: string, kind: History, floor = 6) {
  const rootPath = path.join(path.dirname(dataDir), 'garden');
  fs.mkdirSync(rootPath, { recursive: true });
  const ctx = createContext(loadConfig({ dataDir, port: 49481, roots: [rootPath] }), {
    seedReal: false, discoverVault: false, activityBackground: false,
    nativeHostFlags: { shadowDb: true, agentsSqlite: true, roomsSqlite: true },
  });
  const managed = ctx.agents.managed!, now = new Date().toISOString();
  let simulateTrialWrite: ((db: DatabaseSync) => void) | undefined;
  const create = (idempotencyKey = randomUUID()) => managed.create({
    provider: 'codex', projectId: 'garden', idempotencyKey, config: { model: 'fixture', policy: 'review', trustRuntime: true },
  });
  try {
    ctx.store.state.projects.push({ id: 'garden', name: 'Garden', kind: 'code', description: '', rootPath,
      tags: [], archived: false, createdAt: now, updatedAt: now });
    const key = randomUUID(), kept = create(), other = create(), removed = create(key);
    ctx.rooms.create({ idempotencyKey: randomUUID(), title: 'Garden', participants: [kept, other].map(s => ({ sessionId: s.id })) });
    const db = LatticeDb.open(dataDir), raw = db.rawDb, exec = deterministicLegacyExecId(removed.id);
    ctx.orchestration.store.attachSharedSqlite(() => db);
    try {
      if (floor === 7) db.applyOptionalMigration(7, { feature: 'revision_annotation_provenance' });
      if (kind === 'retained') raw.prepare("INSERT INTO artifacts (id,producer_session_id,kind,sha256,size_bytes,media_type,relative_path,created_at) VALUES(?,?,'report',?,0,'text/plain','fixture',?)")
        .run('fixture', exec, '0'.repeat(64), now);
      if (kind === 'orphan') {
        // The trial removed the member from the authoritative roster but left its execution and mapping.
        simulateTrialWrite = sqlite => {
          const state = JSON.parse(String(sqlite.prepare("SELECT value FROM metadata WHERE key = 'agents_store:orchestration_state'").get()?.value));
          state.managed.sessions = state.managed.sessions.filter((s: { id: string }) => s.id !== removed.id);
          sqlite.prepare("UPDATE metadata SET value = ? WHERE key = 'agents_store:orchestration_state'").run(JSON.stringify(state));
        };
      } else {
        expect(managed.withdraw(removed.id, new Set())).toBe(true);
        if (kind === 'recreated') {
          const marker = 'withdrawn_session:' + removed.id;
          const tomb = raw.prepare('SELECT value FROM metadata WHERE key = ?').get(marker) as { value: string };
          expect(create(key).id).toBe(removed.id);
          simulateTrialWrite = sqlite => { sqlite.prepare('INSERT INTO metadata (key,value) VALUES (?,?)').run(marker, tomb.value); };
        }
      }
    } finally {
      ctx.orchestration.store.attachSharedSqlite(undefined);
      db.close();
    }
  } finally {
    await ctx.rooms.stop();
    ctx.orchestration.stop();
    await ctx.tokenSessions?.stop();
    await managed.shutdown();
    await ctx.nativeHosts?.stop();
    await ctx.providers.runner.shutdown();
  }
  // Shutdown saves the current projection. Simulate the subsequent older writer only after that save.
  if (simulateTrialWrite) {
    const sqlite = new DatabaseSync(path.join(dataDir, 'lattice/lattice.sqlite'));
    try { simulateTrialWrite(sqlite); } finally { sqlite.close(); }
  }
  return () => ['lattice/schema.json', 'lattice/lattice.sqlite', 'lattice/agents-sqlite-authority.json', 'orchestration/state.json',
    'rooms/rooms.json', 'rooms/sqlite-authority.json'].map(f => createHash('sha256').update(fs.readFileSync(path.join(dataDir, f))).digest('hex'));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore Windows temp cleanup races
    }
  }
});

describe('Orion O-4: scripts/release.mjs SQLite authority guards', () => {
  it('detects active/executing and queued managed work from read-only lattice.sqlite when SQLite authority is active (even if frozen state.json is idle)', () => {
    const world = makeIsolatedReleaseWorld();

    // Frozen legacy state.json has all sessions idle and 0 actions.
    fs.writeFileSync(
      path.join(world.dataDir, 'orchestration', 'state.json'),
      JSON.stringify({
        schemaVersion: 8,
        agentsCutover: { authoritativeStore: 'sqlite', cutoverAt: '2026-12-07T00:00:00.000Z' },
        managed: {
          version: 1,
          sessions: [{ id: '11111111111111111111111111111111', title: 'Frozen Idle', execution: 'idle' }],
          actions: [],
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(world.dataDir, 'lattice', 'agents-sqlite-authority.json'),
      JSON.stringify({ version: 1, authoritative: true }),
      'utf8',
    );

    // Authoritative SQLite carries a running session AND a queued pending action.
    writeSqliteOrchestrationState(path.join(world.dataDir, 'lattice', 'lattice.sqlite'), {
      schemaVersion: 7,
      managed: {
        version: 1,
        sessions: [
          { id: '22222222222222222222222222222222', title: 'Live SQLite Builder', execution: 'running' },
        ],
        actions: [
          { id: 'aaaa1111bbbb2222cccc3333dddd4444', sessionId: '22222222222222222222222222222222', delivery: 'pending' },
        ],
      },
    });

    const statusRes = world.runRelease(['status']);
    expect(statusRes.error).toBeUndefined();
    expect(statusRes.status).toBe(0);
    expect(statusRes.stdout).toContain('running managed work: 1, queued sends: 1, unresolved custody: 0');

    // Rollback without --downgrade-data MUST be blocked by guard() seeing the active SQLite work.
    const rollbackRes = world.runRelease(['rollback', '--to', world.snapshotDir]);
    expect(rollbackRes.error).toBeUndefined();
    expect(rollbackRes.status).toBe(2);
    expect(rollbackRes.stderr).toContain('managed work is not settled');
    expect(rollbackRes.stderr).toContain('Live SQLite Builder');
    expect(rollbackRes.stderr).toContain('aaaa1111: pending');
  });

  it('fails closed in activeWork() when SQLite authority is active but lattice.sqlite is missing or unreadable', () => {
    const world = makeIsolatedReleaseWorld();

    fs.writeFileSync(
      path.join(world.dataDir, 'orchestration', 'state.json'),
      JSON.stringify({
        schemaVersion: 8,
        agentsCutover: { authoritativeStore: 'sqlite', cutoverAt: '2026-12-07T00:00:00.000Z' },
        managed: { version: 1, sessions: [], actions: [] },
      }),
      'utf8',
    );
    // Deliberately write corrupt bytes to lattice.sqlite so DatabaseSync fails to open/query it.
    fs.writeFileSync(path.join(world.dataDir, 'lattice', 'lattice.sqlite'), 'NOT_A_VALID_SQLITE_FILE', 'utf8');

    const statusRes = world.runRelease(['status']);
    expect(statusRes.error).toBeUndefined();
    expect(statusRes.status).toBe(0);
    expect(statusRes.stdout).toContain('running managed work: 1, queued sends: 0, unresolved custody: 0');

    const rollbackRes = world.runRelease(['rollback', '--to', world.snapshotDir]);
    expect(rollbackRes.error).toBeUndefined();
    expect(rollbackRes.status).toBe(2);
    expect(rollbackRes.stderr).toContain(
      'SQLite agent authority active but lattice.sqlite could not be read; resolve/export before installing or rolling back',
    );
  });

  it.each(['retained', 'orphan', 'recreated', 'ordinary'] as const)('keeps both SQLite stores on a proven build-only return (%s)', async kind => {
    const world = makeIsolatedReleaseWorld(), { dataDir, snapshotDir, backupsDir, fakeRepo } = world;
    const fingerprint = await cutOver(dataDir, kind, kind === 'retained' || kind === 'recreated' ? 7 : 6);
    const source = path.join(snapshotDir, 'dist-before'), before = fingerprint();
    const trial = recoveryBuild(source);
    // The build restored must be the one actually saved, with a matching digest in the restore record.
    fs.cpSync(source, path.join(fakeRepo, 'dist'), { recursive: true });
    const args = ['rollback', '--to', snapshotDir], warning = kind !== 'ordinary';
    const dry = world.runRelease([...args, '--dry-run']);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).not.toMatch(/would be refused|orchestration.*OFF|--downgrade-data/);
    expect(dry.stdout.includes('Do not export')).toBe(warning);
    expect(fs.readdirSync(backupsDir)).toEqual([path.basename(snapshotDir)]);
    const downgrade = world.runRelease([...args, '--downgrade-data']);
    expect(downgrade.status).toBe(2);
    expect(downgrade.stderr).toContain('SQLite agent authority');
    const swap = world.runRelease(args);
    expect(swap.status, swap.stderr).toBe(0);
    expect(swap.stdout.includes('Do not export')).toBe(warning);
    expect(read(path.join(fakeRepo, 'dist', MANIFEST_FILE)).buildId).toBe(trial.buildId);
    const point = path.join(backupsDir, fs.readdirSync(backupsDir).find(s => s.endsWith('-rollback-restore-point'))!);
    expect(!!read(path.join(point, 'rollback.json')).warning).toBe(warning);
    expect(treeHash(path.join(point, 'dist'))).toEqual(treeHash(source));
    const restore = world.runRelease(['restore', '--from', point]);
    expect(restore.status, restore.stderr).toBe(0);
    expect(restore.stdout.includes('Do not export')).toBe(warning);
    const receipts = path.join(backupsDir, 'records/receipts');
    const swaps = fs.readdirSync(receipts).map(f => read(path.join(receipts, f)));
    expect(swaps.map(r => r.via).sort()).toEqual(['restore', 'rollback']);
    for (const receipt of swaps) expect(!!receipt.reason?.includes('Do not export')).toBe(warning);
    recoveryBuild(source, { corrected: true });
    const modern = world.runRelease([...args, '--dry-run']);
    expect(modern.stdout).not.toMatch(/Do not export|would be refused/);
    expect(modern.status, modern.stderr).toBe(0);
    expect(fingerprint()).toEqual(before);
  }, 45_000);

  it('keeps a bad target, custody or a conversion from using the build-only return path', async () => {
    const w = makeIsolatedReleaseWorld(), digest = await cutOver(w.dataDir, 'orphan', 7);
    const source = path.join(w.snapshotDir, 'dist-before'), from = path.join(w.backupsDir, 'restore');
    const target = path.join(from, 'dist'), old = path.join(w.fakeRepo, 'dist'), before = digest(), installed = treeHash(old);
    fs.cpSync(source, target, { recursive: true });
    const record = (downgraded: boolean) => fs.writeFileSync(path.join(from, 'rollback.json'), JSON.stringify({ repo: w.fakeRepo, data: w.dataDir, fences: [], downgraded }));
    record(false);
    const both = (pattern: RegExp) => {
      for (const args of [['rollback', '--to', w.snapshotDir], ['restore', '--from', from]]) {
        const result = w.runRelease(args);
        expect(result.status, result.stdout).toBe(2);
        expect(result.stderr).toMatch(pattern);
        expect(treeHash(old)).toEqual(installed);
        expect(digest()).toEqual(before);
      }
    };
    for (const folder of [source, target]) recoveryBuild(folder, { reads: 6 });
    both(/cannot read this data/);
    for (const folder of [source, target]) recoveryBuild(folder, { dirty: true });
    both(/Cannot verify a build-only return/);
    for (const folder of [source, target]) {
      recoveryBuild(folder);
      fs.appendFileSync(path.join(folder, 'server/shared/access.js'), '// changed');
    }
    both(/Cannot verify a build-only return/);
    for (const folder of [source, target]) recoveryBuild(folder);
    record(true);
    const restore = w.runRelease(['restore', '--from', from]);
    expect(restore.status).toBe(2);
    expect(restore.stderr).toMatch(/replace legacy state or custody/);
    record(false);
    fs.writeFileSync(path.join(w.dataDir, 'orchestration/custody.json'), JSON.stringify({ records: [{ state: 'cleanup-pending', sessionId: 'kept', actionId: 'held' }] }));
    both(/unresolved custody/);
  }, 45_000);

  it('refuses an unproven return before closing, then recovers the exact trial after a rejected restart', async () => {
    const stage = await makeStage('good', { isolatedCopy: true });
    try {
      const fingerprint = await cutOver(stage.data, 'orphan'), before = fingerprint(), dist = path.join(stage.repo, 'dist');
      const trial = recoveryBuild(dist), args = [...restartArgs(stage, { gatewayPort: 0, healthWait: 3 }), '--channel', 'v2', '--install-dir', path.dirname(stage.exe)];
      const pid = await openApp(stage);
      const refusedBeforeClose = async (expected: string) => {
        const denied = runRelease(stage, args);
        expect(await denied.done, denied.out()).toBe(2);
        expect(denied.out()).toContain(expected);
        expect(calls(stage)).toEqual([]);
        expect(snapshots(stage)).toEqual([]);
        expect(appPid(stage)).toBe(pid);
      };
      const markerFile = path.join(stage.data, 'rooms/sqlite-authority.json'), marker = fs.readFileSync(markerFile);
      fs.writeFileSync(markerFile, JSON.stringify({ ...read(markerFile), authoritative: false }));
      await refusedBeforeClose('Cannot verify a build-only return');
      fs.writeFileSync(markerFile, marker);
      recoveryBuild(dist, { reads: 5 });
      await refusedBeforeClose('current build cannot be restored');
      recoveryBuild(dist, { dirty: true });
      await refusedBeforeClose('Cannot verify a build-only return');
      recoveryBuild(dist);
      await refusedBeforeClose('running build does not match');
      fs.writeFileSync(path.join(dist, MANIFEST_FILE), JSON.stringify(trial));
      nextBuild(stage, 'unhealthy', 'rejected');
      const attempt = runRelease(stage, args);
      expect(await attempt.done, attempt.out()).toBe(4);
      expect(attempt.out()).toContain('Do not export');
      const summary = read(path.join(snapshots(stage)[0]!, 'restart.json'));
      expect(summary).toMatchObject({ outcome: 'rejected', sameAsBefore: true, identity: { verdict: 'matched' } });
      const receipts = summary.receipts.map((id: string) => read(path.join(stage.backups, 'records/receipts', id + '.json')));
      expect(receipts).toContainEqual(expect.objectContaining({ stage: 'rolled-back', phase: 'rollback', reason: expect.stringContaining('Do not export') }));
      expect(receipts.at(-1)).toMatchObject({ stage: 'identity-confirmed', phase: 'rollback',
        observed: { proven: true, build: { buildId: trial.buildId, stamp: trial.stamp } } });
      expect(fingerprint()).toEqual(before);
    } finally { await endStages(); }
  }, 90_000);

  it('refuses rollback --downgrade-data when state.json fence or agents-sqlite-authority.json indicates SQLite authority and leaves state.json untouched', () => {
    const world = makeIsolatedReleaseWorld();

    const statePath = path.join(world.dataDir, 'orchestration', 'state.json');
    const fencedStateText = JSON.stringify({
      schemaVersion: 8,
      agentsCutover: { authoritativeStore: 'sqlite', cutoverAt: '2026-12-07T00:00:00.000Z' },
      managed: { version: 1, sessions: [], actions: [] },
    });
    fs.writeFileSync(statePath, fencedStateText, 'utf8');
    fs.writeFileSync(
      path.join(world.dataDir, 'lattice', 'agents-sqlite-authority.json'),
      JSON.stringify({ version: 1, authoritative: true }),
      'utf8',
    );
    // Idle SQLite so guard() itself would allow rollback if --downgrade-data were not separately refused.
    writeSqliteOrchestrationState(path.join(world.dataDir, 'lattice', 'lattice.sqlite'), {
      schemaVersion: 7,
      managed: { version: 1, sessions: [], actions: [] },
    });

    const res = world.runRelease(['rollback', '--to', world.snapshotDir, '--downgrade-data']);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('export-agents-json.mjs');
    expect(res.stderr).toMatch(/pre-cutover snapshot/i);
    // state.json MUST remain byte-for-byte unchanged (schemaVersion still 8, fence intact!).
    expect(fs.readFileSync(statePath, 'utf8')).toBe(fencedStateText);
  });
});
