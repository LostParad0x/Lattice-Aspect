import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LATTICE_AUTHORITY_MIN_READER,
  LATTICE_SCHEMA_VERSION,
  OPTIONAL_MIGRATION_TRANSITION_FILE,
  latticeSchemaMarkerPath,
  optionalMigrationTransitionPath,
  readLatticeSchemaMarker,
  readOptionalMigrationTransition,
  writeLatticeSchemaMarker,
  writeOptionalMigrationTransition,
} from './data-schema.js';
import { LatticeDb, LatticeDbError } from './lattice-db.js';
import { MIGRATION_001_INITIAL } from './migrations/001-initial.js';
import {
  applyOptionalLatticeMigration,
  LATTICE_MIGRATIONS,
  LATTICE_OPTIONAL_MIGRATIONS,
  runLatticeMigrations,
} from './migrations/index.js';
import { acquireOsWriterLock, acquireSyncWriterLock, WriterLockError, type OsWriterLockHandle, type ProcessInspector } from './writer-lock.js';

interface BuildIdentityApi {
  readSchemaStates: (dataDir: string) => Array<{ store: string; version?: number; minReader?: number; ignoredByOlder?: boolean; sqliteOnlyFeatures?: string[]; problem?: string }>;
  rollbackCompat: (
    states: Array<{ store: string; version?: number; minReader?: number; ignoredByOlder?: boolean; sqliteOnlyFeatures?: string[]; problem?: string }>,
    target: { dataSchemas?: Record<string, { reads: number }> } | undefined,
  ) => { ok: boolean; problems: string[]; fine: string[] };
}

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];
const osLocks: Array<() => Promise<void>> = [];
const spawnedChildren: ChildProcess[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-db-test-'));
  tempDirs.push(dir);
  return dir;
}

function trackDb(db: LatticeDb): LatticeDb {
  openDbs.push(db);
  return db;
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop()!;
    try { child.kill('SIGKILL'); } catch {}
  }
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch {}
  }
  while (osLocks.length > 0) {
    try { await osLocks.pop()!(); } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

async function loadBuildIdentity(): Promise<BuildIdentityApi> {
  const url = new URL('../../scripts/build-identity.mjs', import.meta.url).href;
  return (await import(/* @vite-ignore */ url)) as BuildIdentityApi;
}

function expectedCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LatticeDbError);
  expect((caught as LatticeDbError).code).toBe(code);
}

describe('LatticeDb', () => {
  it('closes without waiting out a reader and retains writes committed after its snapshot', () => {
    const dir = makeTmpDir();
    const writer = trackDb(LatticeDb.open(dir));
    writer.rawDb.exec('CREATE TABLE pending_quit (value INTEGER); INSERT INTO pending_quit VALUES (1)');
    const reader = new DatabaseSync(writer.dbPath, { readOnly: true });
    try {
      reader.exec('BEGIN');
      const values = () => reader.prepare('SELECT value FROM pending_quit').all().map(r => r.value);
      expect(values()).toEqual([1]);
      writer.rawDb.exec('INSERT INTO pending_quit VALUES (2)');
      const started = performance.now();
      writer.close();
      expect(performance.now() - started).toBeLessThan(4_000); // The normal 5 s busy timeout would expire here.
      expect(values()).toEqual([1]);
      reader.exec('COMMIT');
      expect(values()).toEqual([1, 2]);
    } finally { reader.close(); }
    const next = trackDb(LatticeDb.open(dir));
    expect(next.rawDb.prepare('SELECT value FROM pending_quit').all().map(r => r.value)).toEqual([1, 2]);
  });

  it('initializes all tables, composite indexes, WAL mode, user_version=1, schema.json, and reopens idempotently', () => {
    const dir = makeTmpDir();
    const db = trackDb(LatticeDb.open(dir));

    expect(db.readOnly).toBe(false);
    expect(db.schemaTooNew).toBe(false);
    expect(db.schemaVersion).toBe(LATTICE_SCHEMA_VERSION);
    expect(db.dataDir).toBe(dir);
    expect(db.dbPath).toBe(path.join(dir, 'lattice', 'lattice.sqlite'));

    const journalMode = (db.rawDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
    const syncMode = Number((db.rawDb.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous);
    const fkMode = Number((db.rawDb.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys);
    expect(journalMode.toLowerCase()).toBe('wal');
    expect(syncMode).toBe(2);
    expect(fkMode).toBe(1);

    const tables = (db.rawDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    expect(tables).toEqual([
      'agents',
      'artifacts',
      'compute_allocation_events',
      'compute_allocations',
      'conversations',
      'decisions',
      'diff_annotations',
      'dispatches',
      'execution_events',
      'execution_hosts',
      'execution_sessions',
      'host_pairings',
      'host_session_tokens',
      'import_receipts',
      'legacy_cursor_records',
      'mailbox',
      'messages',
      'metadata',
      'outbox',
      'outbox_results',
      'review_findings',
      'reviews',
      'room_shadow_meta',
      'runs',
      'schema_migrations',
      'tasks',
      'threads',
      'turn_reservations',
      'wake_capabilities',
      'worktree_pool_entries',
    ]);

    const indexes = (db.rawDb.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    expect(indexes).toEqual([
      'idx_agents_handle',
      'idx_artifacts_project_kind',
      'idx_compute_alloc_state_exp',
      'idx_compute_events_alloc',
      'idx_decisions_proj_scope_rev',
      'idx_diff_annotations_proj_rev_file',
      'idx_dispatches_run_task',
      'idx_execution_events_op_seq',
      'idx_execution_sessions_agent_state',
      'idx_execution_sessions_provider_session',
      'idx_host_pairings_status',
      'idx_host_tokens_host_exp',
      'idx_mailbox_recipient_status',
      'idx_messages_conv_seq',
      'idx_outbox_scope_created',
      'idx_outbox_state_next_attempt',
      'idx_review_findings_rev_sev_status',
      'idx_reviews_proj_task_verdict',
      'idx_tasks_run_status',
      'idx_turn_reservations_conv_state',
      'idx_turn_reservations_conv_trigger',
      'idx_worktree_pool_repo_state',
    ]);

    const marker = readLatticeSchemaMarker(dir);
    expect(marker).toBeDefined();
    expect(marker?.store).toBe('lattice');
    expect(marker?.version).toBe(LATTICE_SCHEMA_VERSION);
    expect(marker?.minReader).toBe(1);
    expect(marker?.ignoredByOlder).toBe(true);

    const ts = '2026-12-02T14:00:00.000Z';
    db.transaction((raw) => {
      raw.prepare("INSERT INTO metadata(key, value) VALUES ('boot', 'ok')").run();
      raw.prepare(`INSERT INTO agents(id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider, status, config_version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'agent_alpha', 'alpha', 'Alpha', 210, 'Reviewer', '{"role":"review","policy":"review"}', 'standard', 'codex', 'active', 1, ts, ts,
      );
    });
    db.close();

    const reopened = trackDb(LatticeDb.open(dir));
    expect(reopened.schemaVersion).toBe(LATTICE_SCHEMA_VERSION);
    const meta = reopened.rawDb.prepare("SELECT value FROM metadata WHERE key = 'boot'").get() as { value: string };
    expect(meta.value).toBe('ok');
    const migrations = reopened.rawDb.prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC').all() as Array<{ version: number; name: string }>;
    expect(migrations).toEqual(LATTICE_MIGRATIONS.map((m) => ({ version: m.version, name: m.name })));
    reopened.close();

    // Forward-only migration upgrade check: v1 DB upgrades cleanly to v2 without losing v1 rows
    const upgradeDir = makeTmpDir();
    const upgradeLatticeDir = path.join(upgradeDir, 'lattice');
    fs.mkdirSync(upgradeLatticeDir, { recursive: true });
    const v1Db = new DatabaseSync(path.join(upgradeLatticeDir, 'lattice.sqlite'));
    runLatticeMigrations(v1Db, { migrations: [MIGRATION_001_INITIAL] });
    v1Db.prepare("INSERT INTO metadata(key, value) VALUES ('v1_preserved', 'yes')").run();
    v1Db.close();

    const upgraded = trackDb(LatticeDb.open(upgradeDir));
    expect(upgraded.schemaVersion).toBe(LATTICE_SCHEMA_VERSION);
    expect((upgraded.rawDb.prepare("SELECT value FROM metadata WHERE key = 'v1_preserved'").get() as { value: string }).value).toBe('yes');
    expect((upgraded.rawDb.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('outbox_results', 'execution_events')").get() as { n: number }).n).toBe(2);
    upgraded.close();
  });

  it('rolls back atomically on crash mid-migration (user_version=0) and recovers cleanly on next open', () => {
    const dir = makeTmpDir();
    expectedCode(() => {
      LatticeDb.open(dir, {
        onBeforeMigrationCommit: (version) => {
          if (version === 1) throw new Error('Injected crash right before commit');
        },
      });
    }, 'MIGRATION_FAILED');

    const lockPath = path.join(dir, 'lattice', 'lattice.writer.lock');
    expect(fs.existsSync(lockPath)).toBe(false);

    const raw = new DatabaseSync(path.join(dir, 'lattice', 'lattice.sqlite'));
    const version = Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    raw.close();
    expect(version).toBe(0);
    expect(tables).toEqual([]);

    const recovered = trackDb(LatticeDb.open(dir));
    expect(recovered.schemaVersion).toBe(LATTICE_SCHEMA_VERSION);
    expect(recovered.transaction((r) => (r.prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number }).n)).toBe(0);
    recovered.close();
  });

  it('enforces CHECK constraints rejecting cursor on active tables while isolating legacy_cursor_records', () => {
    const dir = makeTmpDir();
    const db = trackDb(LatticeDb.open(dir));
    const ts = '2026-12-02T14:00:00.000Z';
    const scopeSha = createHash('sha256').update('scope').digest('hex');

    db.transaction((raw) => {
      raw.prepare(`INSERT INTO agents(id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider, status, config_version, created_at, updated_at)
        VALUES ('agent_alpha', 'alpha', 'Alpha', 180, 'Coder', '{"role":"edit","policy":"workspace"}', 'standard', 'claude', 'active', 1, ?, ?)`).run(ts, ts);
      raw.prepare(`INSERT INTO execution_hosts(id, name, transport, endpoint, status, capabilities_json, created_at, updated_at)
        VALUES ('host_local', 'Local Host', 'local_pipe', '\\\\.\\pipe\\lattice-test', 'online', '{}', ?, ?)`).run(ts, ts);
    });

    expect(() => {
      db.transaction((raw) => {
        raw.prepare(`INSERT INTO agents(id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider, status, config_version, created_at, updated_at)
          VALUES ('agent_bad', 'bad', 'Bad', 10, 'Test', '{}', 'standard', 'cursor', 'active', 1, ?, ?)`).run(ts, ts);
      });
    }).toThrow(/CHECK constraint failed/i);

    expect(() => {
      db.transaction((raw) => {
        raw.prepare(`INSERT INTO execution_sessions(id, agent_id, host_id, cwd, provider, mode, access, fencing_epoch, custody_state, state, agent_config_version, context_scope_hash, created_at, updated_at)
          VALUES ('exec_bad', 'agent_alpha', 'host_local', 'C:\\repo', 'cursor', 'structured_turn', 'read', 1, 'idle', 'idle', 1, ?, ?, ?)`).run(scopeSha, ts, ts);
      });
    }).toThrow(/CHECK constraint failed/i);

    db.transaction((raw) => {
      raw.prepare(`INSERT INTO legacy_cursor_records(id, source_session_id, provider_label, title, cwd, payload_json, quarantined_at)
        VALUES ('cur_1', 'legacy-sess-1', 'Cursor (removed)', 'Old chat', 'C:\\repo', '{}', ?)`).run(ts);
    });
    expect(() => {
      db.transaction((raw) => {
        raw.prepare(`INSERT INTO legacy_cursor_records(id, source_session_id, provider_label, title, cwd, payload_json, quarantined_at)
          VALUES ('cur_2', 'legacy-sess-2', 'cursor', 'Bad label', 'C:\\repo', '{}', ?)`).run(ts);
      });
    }).toThrow(/CHECK constraint failed/i);
    db.close();
  });

  it('opens read-only (SCHEMA_TOO_NEW) on newer minReader/user_version and rebuilds deleted schema.json with ignoredByOlder=false from SQLite metadata', async () => {
    const futureVersion = LATTICE_SCHEMA_VERSION + 1;
    const dirMarker = makeTmpDir();
    const init1 = trackDb(LatticeDb.open(dirMarker));
    init1.close();
    writeLatticeSchemaMarker(dirMarker, {
      store: 'lattice',
      version: futureVersion,
      minReader: futureVersion,
      ignoredByOlder: false,
      writtenAt: '2026-12-02T14:00:00.000Z',
    });

    const roByMarker = trackDb(LatticeDb.open(dirMarker));
    expect(roByMarker.readOnly).toBe(true);
    expect(roByMarker.schemaTooNew).toBe(true);
    expectedCode(() => roByMarker.transaction(() => 1), 'SCHEMA_TOO_NEW');
    expectedCode(() => roByMarker.markSqliteOnlyFeature('x'), 'SCHEMA_TOO_NEW');
    roByMarker.close();

    const dirUserVer = makeTmpDir();
    const init2 = trackDb(LatticeDb.open(dirUserVer));
    init2.rawDb.exec(`PRAGMA user_version = ${futureVersion};`);
    init2.close();

    const roByUserVer = trackDb(LatticeDb.open(dirUserVer));
    expect(roByUserVer.readOnly).toBe(true);
    expect(roByUserVer.schemaTooNew).toBe(true);
    expect(roByUserVer.schemaVersion).toBe(futureVersion);
    expectedCode(() => roByUserVer.transaction(() => 1), 'SCHEMA_TOO_NEW');
    roByUserVer.close();

    // Section 3 Items 1 & 2: rollbackCompat refuses rollback after markSqliteOnlyFeature AND survives deleting schema.json
    const dirCompat = makeTmpDir();
    const dbCompat = trackDb(LatticeDb.open(dirCompat));
    const buildId = await loadBuildIdentity();
    const olderBuild = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 } } };

    expect(buildId.rollbackCompat(buildId.readSchemaStates(dirCompat), olderBuild).ok).toBe(true);

    const updatedMarker = dbCompat.markSqliteOnlyFeature('decisions_v2');
    expect(updatedMarker.ignoredByOlder).toBe(false);
    expect(updatedMarker.sqliteOnlyFeatures).toContain('decisions_v2');
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dirCompat), olderBuild).ok).toBe(false);
    dbCompat.close();

    // Delete schema.json while sqlite metadata still holds sqlite_only_features -> reopen MUST rebuild with ignoredByOlder: false
    fs.unlinkSync(latticeSchemaMarkerPath(dirCompat));
    expect(readLatticeSchemaMarker(dirCompat)).toBeUndefined();

    const rebuiltDb = trackDb(LatticeDb.open(dirCompat));
    const rebuiltMarker = readLatticeSchemaMarker(dirCompat);
    expect(rebuiltMarker?.ignoredByOlder).toBe(false);
    expect(rebuiltMarker?.sqliteOnlyFeatures).toEqual(['decisions_v2']);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dirCompat), olderBuild).ok).toBe(false);
    rebuiltDb.close();
  });

  it('enforces unified OS-held and sync writer locks, handles PID reuse/empty locks/takeover races safely, and guards paths/hardlinks', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'lattice', 'lattice.sqlite');
    const lockPath = path.join(dir, 'lattice', 'lattice.writer.lock');

    // 1. OS-held lock (primary A1/A5 lock)
    const osLock = await acquireOsWriterLock(dbPath);
    osLocks.push(osLock.release);

    // Second OS lock fails with WRITER_LOCKED
    await expect(acquireOsWriterLock(dbPath)).rejects.toMatchObject({ code: 'WRITER_LOCKED' });

    // Direct LatticeDb.open without the active osLockHandle is refused while OS lock is active
    expectedCode(() => LatticeDb.open(dir), 'WRITER_LOCKED');

    // Forged osLockHandle is also rejected with WRITER_LOCKED
    const forgedHandle: OsWriterLockHandle = { endpoint: osLock.endpoint, release: async () => {} };
    expectedCode(() => LatticeDb.open(dir, { osLockHandle: forgedHandle }), 'WRITER_LOCKED');

    // Dedicated DB worker opening with the active unforgeable osLockHandle succeeds and writes
    const txDurations: number[] = [];
    const workerDb = trackDb(LatticeDb.open(dir, {
      osLockHandle: osLock,
      onTransactionComplete: (ms) => txDurations.push(ms),
    }));
    workerDb.transaction((raw) => {
      raw.prepare("INSERT INTO metadata(key, value) VALUES ('worker', 'ok')").run();
    });
    expect(txDurations.length).toBeGreaterThanOrEqual(1);
    expect(txDurations[0]!).toBeGreaterThanOrEqual(0);
    const ckpt = workerDb.checkpoint('TRUNCATE');
    expect(ckpt.busy).toBe(0);
    workerDb.close();
    await osLock.release();
    osLocks.pop();

    // Released osLockHandle cannot be reused after release()
    expectedCode(() => LatticeDb.open(dir, { osLockHandle: osLock }), 'WRITER_LOCKED');

    // 2. Sync lock concurrency & readOnly open
    const writer1 = trackDb(LatticeDb.open(dir));
    expectedCode(() => LatticeDb.open(dir), 'WRITER_LOCKED');

    const reader = trackDb(LatticeDb.open(dir, { readOnly: true }));
    expect(reader.readOnly).toBe(true);
    expectedCode(() => reader.transaction(() => 1), 'READ_ONLY');
    reader.close();
    writer1.close();
    writer1.close();

    // 3. Empty/corrupt lock file fails closed (WRITER_LOCKED)
    fs.writeFileSync(lockPath, '', 'utf8');
    expectedCode(() => LatticeDb.open(dir), 'WRITER_LOCKED');
    fs.unlinkSync(lockPath);

    // 4. Verified dead PID recovery
    const deadPidRaw = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    const deadPid = Number(deadPidRaw.trim());
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, startTime: '2026-12-02T00:00:00.0000000Z', instanceId: 'stale-dead', acquiredAt: '2026-12-02T00:00:00.000Z' }),
      'utf8',
    );
    const writer2 = trackDb(LatticeDb.open(dir));
    writer2.close();
    expect(fs.existsSync(lockPath)).toBe(false);

    // 5. PID reuse detection: same PID alive in OS, but startTime differs -> treated as dead and safely recovered
    const reusedInspector: ProcessInspector = {
      isPidAlive: (pid) => pid === 424242 || pid === process.pid,
      getProcessStartTime: (pid) => (pid === 424242 ? '2026-12-02T12:00:00.0000000Z' : '2026-12-02T12:05:00.0000000Z'),
    };
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 424242, startTime: '2026-12-01T08:00:00.0000000Z', instanceId: 'reused-pid', acquiredAt: '2026-12-01T08:00:00.000Z' }),
      'utf8',
    );
    const reusedDb = trackDb(LatticeDb.open(dir, { inspector: reusedInspector }));
    reusedDb.close();

    // 6. Unverifiable live PID (getProcessStartTime returns undefined) -> fails closed (WRITER_LOCKED)
    const unverifiableInspector: ProcessInspector = {
      isPidAlive: () => true,
      getProcessStartTime: (pid) => (pid === process.pid ? '2026-12-02T12:05:00.0000000Z' : undefined),
    };
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 424243, startTime: '2026-12-02T10:00:00.0000000Z', instanceId: 'unverifiable', acquiredAt: '2026-12-02T10:00:00.000Z' }),
      'utf8',
    );
    expectedCode(() => LatticeDb.open(dir, { inspector: unverifiableInspector }), 'WRITER_LOCKED');
    fs.unlinkSync(lockPath);

    // 7. Concurrent stale-lock takeover mutex prevents double-acquire race
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, startTime: '2026-12-02T00:00:00.0000000Z', instanceId: 'stale-race', acquiredAt: '2026-12-02T00:00:00.000Z' }),
      'utf8',
    );
    const takeoverPath = `${lockPath}.takeover`;
    fs.writeFileSync(
      takeoverPath,
      JSON.stringify({ pid: process.pid, startTime: '2026-12-02T12:05:00.0000000Z', instanceId: 'other-opener', acquiredAt: '2026-12-02T12:05:00.000Z' }),
      'utf8',
    );
    expect(() => acquireSyncWriterLock(lockPath, {
      dbPath,
      inspector: {
        isPidAlive: (pid) => pid === process.pid,
        getProcessStartTime: (pid) => (pid === process.pid ? '2026-12-02T12:05:00.0000000Z' : undefined),
      },
    })).toThrow(WriterLockError);
    fs.unlinkSync(takeoverPath);
    fs.unlinkSync(lockPath);

    // 8. Path & hardlink guards
    expectedCode(() => LatticeDb.open('relative/lattice-dir'), 'INVALID_PATH');
    expectedCode(() => LatticeDb.open('\\\\server\\share\\lattice'), 'INVALID_PATH');

    const hardlinkPath = path.join(dir, 'lattice-hardlink.sqlite');
    fs.linkSync(dbPath, hardlinkPath);
    expectedCode(() => LatticeDb.open(dir), 'UNSAFE_FILE');
    fs.unlinkSync(hardlinkPath);
  });

  it('enforces single-writer exclusion across 4 racing child OS processes and recovers cleanly after SIGKILL', async () => {
    const baseDir = makeTmpDir();
    const dbDir = path.join(baseDir, 'db-root');
    fs.mkdirSync(dbDir, { recursive: true });
    // Pre-initialize schema so child processes race strictly on lock acquisition rather than schema creation.
    const initDb = trackDb(LatticeDb.open(dbDir));
    initDb.close();

    const scriptPath = path.join(baseDir, 'lock-racer.mjs');
    const barrierDir = path.join(baseDir, 'barrier');
    fs.mkdirSync(barrierDir, { recursive: true });
    const goFile = path.join(barrierDir, 'go');
    const latticeDbUrl = pathToFileURL(path.resolve(__dirname, 'lattice-db.ts')).href;
    fs.writeFileSync(
      scriptPath,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "import { registerHooks } from 'node:module';",
        "registerHooks({ resolve(s, c, next) { if (!/^\\.\\.?\\/.*\\.js$/.test(s)) return next(s, c); try { return next(s.slice(0, -3) + '.ts', c); } catch { return next(s, c); } } });",
        `const { LatticeDb } = await import(${JSON.stringify(latticeDbUrl)});`,
        'const mode = process.argv[2];',
        'const targetDir = process.argv[3];',
        'const barrierPath = process.argv[4];',
        'const idx = process.argv[5];',
        "if (mode === 'race' && barrierPath && idx) {",
        '  fs.writeFileSync(path.join(barrierPath, `ready-${idx}`), String(process.pid));',
        '  const deadline = Date.now() + 10_000;',
        "  while (!fs.existsSync(path.join(barrierPath, 'go'))) {",
        '    if (Date.now() > deadline) throw new Error("Barrier timeout");',
        '    await new Promise((r) => setTimeout(r, 10));',
        '  }',
        '}',
        'try {',
        '  const db = LatticeDb.open(targetDir);',
        "  if (mode === 'hold-kill') {",
        "    process.stdout.write('READY\\n');",
        '    setTimeout(() => { db.close(); process.exit(0); }, 10_000);',
        '  } else {',
        '    db.transaction((raw) => {',
        "      raw.prepare(\"INSERT OR REPLACE INTO metadata(key, value) VALUES ('race_winner', ?)\").run(String(process.pid));",
        '    });',
        '    // Hold the exclusive writer lock until all 3 peer racers report rejection (bounded fallback so a real double-winner still surfaces).',
        '    const holdDeadline = Date.now() + 4_000;',
        '    while (Date.now() < holdDeadline) {',
        "      const rejectedCount = fs.readdirSync(barrierPath).filter((f) => f.startsWith('rejected-')).length;",
        '      if (rejectedCount >= 3) break;',
        '      await new Promise((r) => setTimeout(r, 15));',
        '    }',
        '    db.close();',
        "    process.stdout.write(JSON.stringify({ outcome: 'won', pid: process.pid }) + '\\n');",
        '    process.exit(0);',
        '  }',
        '} catch (err) {',
        "  if (mode === 'race' && barrierPath && idx) fs.writeFileSync(path.join(barrierPath, `rejected-${idx}`), String(process.pid));",
        "  process.stdout.write(JSON.stringify({ outcome: 'rejected', code: err?.code ?? 'ERR', message: String(err?.message ?? err) }) + '\\n');",
        '  process.exit(0);',
        '}',
      ].join('\n'),
      'utf8',
    );

    const runRaceChild = (mode: 'race' | 'hold-kill', idx = '0'): Promise<{ stdout: string; stderr: string; exitCode: number | null }> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', scriptPath, mode, dbDir, barrierDir, idx], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      spawnedChildren.push(child);
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Bounded child race process exceeded 15000ms (${mode})`));
      }, 15_000);
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode: code });
      });
    });

    // Race 4 OS child processes synchronized at a readiness barrier so all 4 enter LatticeDb.open() together.
    const racers = [
      runRaceChild('race', '1'),
      runRaceChild('race', '2'),
      runRaceChild('race', '3'),
      runRaceChild('race', '4'),
    ];
    const readyDeadline = Date.now() + 10_000;
    while (['1', '2', '3', '4'].some((i) => !fs.existsSync(path.join(barrierDir, `ready-${i}`)))) {
      if (Date.now() > readyDeadline) throw new Error('Timed out waiting for 4 race children to reach barrier');
      await new Promise((r) => setTimeout(r, 15));
    }
    fs.writeFileSync(goFile, 'go\n', 'utf8');
    const results = await Promise.all(racers);

    const parsed = results.map((r) => JSON.parse(r.stdout.split('\n').pop() || '{}') as { outcome: string; code?: string; message?: string; pid?: number });
    const winners = parsed.filter((p) => p.outcome === 'won');
    const losers = parsed.filter((p) => p.outcome === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(3);
    const winnerPid = winners[0]!.pid;
    expect(winnerPid).toBeGreaterThan(0);
    for (const loser of losers) {
      expect(loser.code).toBe('WRITER_LOCKED');
      expect(loser.message ?? '').not.toContain('Unable to verify current process start time');
      expect(loser.message ?? '').toMatch(new RegExp(`held by PID ${winnerPid}\\b|takeover in progress`, 'i'));
    }

    // Spawn a 5th process, wait until it holds the lock, then SIGKILL it abruptly and verify stale recovery.
    await new Promise<void>((resolve, reject) => {
      const victim = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', scriptPath, 'hold-kill', dbDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      spawnedChildren.push(victim);
      let killed = false;
      const killTimer = setTimeout(() => {
        try { victim.kill('SIGKILL'); } catch {}
        reject(new Error('SIGKILL test child exceeded 15000ms'));
      }, 15_000);
      victim.stdout?.on('data', (chunk: Buffer) => {
        if (!killed && chunk.toString('utf8').includes('READY')) {
          killed = true;
          victim.kill('SIGKILL');
        }
      });
      victim.once('exit', () => {
        clearTimeout(killTimer);
        if (!killed) {
          reject(new Error('Victim child exited before READY'));
          return;
        }
        resolve();
      });
    });

    // Fresh opener cleanly recovers stale lock left by SIGKILL and writes successfully.
    const recovered = trackDb(LatticeDb.open(dbDir));
    recovered.transaction((raw) => {
      raw.prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('after_sigkill', 'ok')").run();
    });
    expect((recovered.rawDb.prepare("SELECT value FROM metadata WHERE key = 'after_sigkill'").get() as { value: string }).value).toBe('ok');
    recovered.close();
  });

  it('A2 + O-2: raises minReader and user_version to 6 on authority markSqliteOnlyFeature so older v2 (reads: 5) and v1 are blocked while keeping shadow-only DBs at minReader=1 and user_version=4', async () => {
    const declared = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../shared/data-schemas.json'), 'utf8'),
    ) as { stores: Record<string, number> };
    expect(LATTICE_AUTHORITY_MIN_READER).toBe(6);
    expect(LATTICE_SCHEMA_VERSION).toBe(7);
    expect(declared.stores.lattice).toBe(LATTICE_SCHEMA_VERSION);

    const dir = makeTmpDir();
    const db = trackDb(LatticeDb.open(dir));
    const buildId = await loadBuildIdentity();
    const v1Target = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 } } };
    const olderV2Target = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };
    const currentV2Target = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 6 } } };

    // Shadow-only DB: version 7, minReader 1, ignoredByOlder true, user_version 4 -> safely rollable-back to both older v2 (reads: 5/6) and v1.
    const initialMarker = readLatticeSchemaMarker(dir);
    expect(initialMarker).toMatchObject({ store: 'lattice', version: LATTICE_SCHEMA_VERSION, minReader: 1, ignoredByOlder: true });
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), v1Target).ok).toBe(true);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), olderV2Target).ok).toBe(true);

    // Writing an authority SQLite-only feature raises minReader to 6, PRAGMA user_version to 6, and flips ignoredByOlder to false.
    const marked = db.markSqliteOnlyFeature('rooms_sqlite');
    expect(marked).toMatchObject({
      store: 'lattice',
      version: LATTICE_SCHEMA_VERSION,
      minReader: 6,
      ignoredByOlder: false,
      sqliteOnlyFeatures: ['rooms_sqlite'],
    });
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
    const states = buildId.readSchemaStates(dir);
    expect(states[0]?.sqliteOnlyFeatures).toEqual(['rooms_sqlite']);

    const v1Check = buildId.rollbackCompat(states, v1Target);
    expect(v1Check.ok).toBe(false);
    expect(v1Check.problems[0]).toContain('rooms_sqlite');

    const olderV2Check = buildId.rollbackCompat(states, olderV2Target);
    expect(olderV2Check.ok).toBe(false);
    expect(olderV2Check.problems[0]).toContain('rooms_sqlite');

    expect(buildId.rollbackCompat(states, currentV2Target).ok).toBe(true);
    db.close();

    // Deleting schema.json and reopening still rebuilds minReader: 6 & ignoredByOlder: false from SQLite metadata,
    // and THIS build (LATTICE_SCHEMA_VERSION = 7) reopens the user_version=6 DB read-write cleanly without escalating to 7!
    fs.unlinkSync(latticeSchemaMarkerPath(dir));
    const reopened = trackDb(LatticeDb.open(dir));
    expect(reopened.readOnly).toBe(false);
    expect(reopened.schemaTooNew).toBe(false);
    expect(Number((reopened.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
    expect(readLatticeSchemaMarker(dir)).toMatchObject({
      version: LATTICE_SCHEMA_VERSION,
      minReader: 6,
      ignoredByOlder: false,
      sqliteOnlyFeatures: ['rooms_sqlite'],
    });
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), olderV2Target).ok).toBe(false);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), v1Target).ok).toBe(false);
    reopened.close();
  });

  it('A2: backfills existing v2 DB with pre-existing diff_annotations row and legacy v4/minReader=1 marker on LatticeDb.open', async () => {
    const dir = makeTmpDir();
    const latticeDir = path.join(dir, 'lattice');
    fs.mkdirSync(latticeDir, { recursive: true });
    const dbPath = path.join(latticeDir, 'lattice.sqlite');
    const ts = '2026-12-05T12:00:00.000Z';

    // Simulate an existing v2 DB created before A2: user_version=4, pre-existing diff_annotations row,
    // no sqlite_only_features metadata, and legacy schema.json { version: 4, minReader: 1, ignoredByOlder: true }.
    const raw = new DatabaseSync(dbPath);
    runLatticeMigrations(raw);
    raw.prepare(
      `INSERT INTO diff_annotations(id, project_id, repository_key, revision_ref, file_path, side, start_line, end_line, body, author_kind, author_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('ann_legacy_1', 'proj_1', 'repo_1', 'rev_1', 'src/index.ts', 'after', 1, 2, 'Pre-existing annotation', 'human', 'owner', 'open', ts, ts);
    raw.close();

    writeLatticeSchemaMarker(dir, {
      store: 'lattice',
      version: 4,
      minReader: 1,
      ignoredByOlder: true,
      writtenAt: ts,
    });

    // Opening via production LatticeDb.open must detect the existing legacy v5 SQLite-only row and upgrade
    // schema.json to floor 5 (blocking reads: 4 and v1 while keeping reads: 5 compatible and user_version=4).
    const opened = trackDb(LatticeDb.open(dir));
    const upgradedMarker = readLatticeSchemaMarker(dir);
    expect(upgradedMarker).toMatchObject({
      store: 'lattice',
      version: 5,
      minReader: 5,
      ignoredByOlder: false,
      sqliteOnlyFeatures: ['revision_annotations'],
    });
    expect(Number((opened.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);

    const buildId = await loadBuildIdentity();
    const states = buildId.readSchemaStates(dir);
    const v2Reads4 = buildId.rollbackCompat(states, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 4 } } });
    const v2Reads5 = buildId.rollbackCompat(states, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } });
    const v1NoLattice = buildId.rollbackCompat(states, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 } } });
    expect(v2Reads4.ok).toBe(false);
    expect(v2Reads4.problems[0]).toContain('revision_annotations');
    expect(v2Reads5.ok).toBe(true);
    expect(v1NoLattice.ok).toBe(false);
    expect(v1NoLattice.problems[0]).toContain('revision_annotations');
    opened.close();

    // Also verify backfill for rooms_sqlite_authoritative='1' metadata key on an existing v4 DB (raises user_version to 6 too).
    const dirRooms = makeTmpDir();
    fs.mkdirSync(path.join(dirRooms, 'lattice'), { recursive: true });
    const rawRooms = new DatabaseSync(path.join(dirRooms, 'lattice', 'lattice.sqlite'));
    runLatticeMigrations(rawRooms);
    rawRooms.prepare("INSERT INTO metadata(key, value) VALUES ('rooms_sqlite_authoritative', '1')").run();
    rawRooms.close();
    writeLatticeSchemaMarker(dirRooms, { store: 'lattice', version: 4, minReader: 1, ignoredByOlder: true, writtenAt: ts });

    const openedRooms = trackDb(LatticeDb.open(dirRooms));
    expect(readLatticeSchemaMarker(dirRooms)).toMatchObject({
      version: 6,
      minReader: 6,
      ignoredByOlder: false,
      sqliteOnlyFeatures: ['rooms_sqlite'],
    });
    expect(Number((openedRooms.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
    openedRooms.close();

    // Conversely, an existing v4 DB with ONLY shadow rows (no SQLite-only tables populated) stays rollable-back!
    const dirShadow = makeTmpDir();
    fs.mkdirSync(path.join(dirShadow, 'lattice'), { recursive: true });
    const rawShadow = new DatabaseSync(path.join(dirShadow, 'lattice', 'lattice.sqlite'));
    runLatticeMigrations(rawShadow);
    rawShadow.prepare(
      `INSERT INTO agents(id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider, status, config_version, created_at, updated_at)
       VALUES ('agent_sh', 'sh', 'Shadow', 120, 'Helper', '{}', 'standard', 'codex', 'active', 1, ?, ?)`,
    ).run(ts, ts);
    rawShadow.close();
    writeLatticeSchemaMarker(dirShadow, { store: 'lattice', version: 4, minReader: 1, ignoredByOlder: true, writtenAt: ts });

    const openedShadow = trackDb(LatticeDb.open(dirShadow));
    expect(readLatticeSchemaMarker(dirShadow)).toMatchObject({
      version: LATTICE_SCHEMA_VERSION,
      minReader: 1,
      ignoredByOlder: true,
    });
    expect(Number((openedShadow.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dirShadow), { dataSchemas: { lattice: { reads: 5 } } }).ok).toBe(true);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dirShadow), { dataSchemas: { issues: { reads: 1 } } }).ok).toBe(true);
    openedShadow.close();
  });

  it('P-1: preserves v5 compatibility on synthetic Robin marker (orchestration_v2 + worktree_pool, both authority switches OFF) and enforces reserved migration versions 5-6', async () => {
    const dir = makeTmpDir();
    const latticeDir = path.join(dir, 'lattice');
    fs.mkdirSync(latticeDir, { recursive: true });
    const dbPath = path.join(latticeDir, 'lattice.sqlite');
    const ts = '2026-12-06T08:30:00.000Z';

    // 1. Seed a synthetic copy of the owner’s exact v2 marker (version 5, minReader 5, ignoredByOlder false,
    //    sqliteOnlyFeatures: ['orchestration_v2', 'worktree_pool']) and user_version 4 DB.
    const raw = new DatabaseSync(dbPath);
    runLatticeMigrations(raw);
    raw.prepare("INSERT INTO metadata(key, value) VALUES ('sqlite_only_features', ?)").run(
      JSON.stringify(['orchestration_v2', 'worktree_pool']),
    );
    raw.close();

    const syntheticRobinMarker = {
      store: 'lattice' as const,
      version: 5,
      minReader: 5,
      ignoredByOlder: false,
      writtenAt: ts,
      sqliteOnlyFeatures: ['orchestration_v2', 'worktree_pool'],
    };
    writeLatticeSchemaMarker(dir, syntheticRobinMarker);
    const markerPath = latticeSchemaMarkerPath(dir);
    const exactBytesBefore = fs.readFileSync(markerPath);

    // 2. Ordinary LatticeDb.open with both authority switches OFF MUST leave schema.json byte-for-byte unchanged
    //    and PRAGMA user_version at 4 so predecessor 7918636f (reads: 5) still accepts it!
    const db = trackDb(LatticeDb.open(dir));
    const exactBytesAfterOpen = fs.readFileSync(markerPath);
    expect(exactBytesAfterOpen.equals(exactBytesBefore)).toBe(true);
    expect(readLatticeSchemaMarker(dir)).toEqual(syntheticRobinMarker);
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);

    const buildId = await loadBuildIdentity();
    const target7918636f = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), target7918636f).ok).toBe(true);

    // 3. Further writes to ALL FIVE legacy v5 features keep version 5, minReader 5, user_version 4!
    for (const legacyFeature of [
      'worktree_pool',
      'orchestration_v2',
      'revision_annotations',
      'headless_host',
      'compute_allocations',
    ] as const) {
      const afterLegacy = db.markSqliteOnlyFeature(legacyFeature);
      expect(afterLegacy.version).toBe(5);
      expect(afterLegacy.minReader).toBe(5);
      expect(afterLegacy.ignoredByOlder).toBe(false);
      expect(afterLegacy.sqliteOnlyFeatures).toContain(legacyFeature);
      expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), target7918636f).ok).toBe(true);
    }

    // 4. Marking agents_sqlite raises minReader to 6 and PRAGMA user_version to 6 (blocking reads: 5),
    //    and subsequent worktree_pool writes NEVER lower minReader below 6!
    const afterAgents = db.markSqliteOnlyFeature('agents_sqlite');
    expect(afterAgents.version).toBe(6);
    expect(afterAgents.minReader).toBe(6);
    expect(afterAgents.ignoredByOlder).toBe(false);
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), target7918636f).ok).toBe(false);

    const afterPoolPostCutover = db.markSqliteOnlyFeature('worktree_pool');
    expect(afterPoolPostCutover.minReader).toBe(6);
    expect(afterPoolPostCutover.version).toBe(6);
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), target7918636f).ok).toBe(false);
    db.close();

    // 5. Runtime migration guard: versions 5 and 6 are reserved; migrations after 004 must use version >= 7!
    const guardDb = new DatabaseSync(':memory:');
    try {
      expect(() =>
        runLatticeMigrations(guardDb, {
          migrations: [
            ...LATTICE_MIGRATIONS,
            { version: 5, name: '005-forbidden', sql: 'SELECT 1;' },
          ],
        }),
      ).toThrow(/reserved/i);
      expect(() =>
        runLatticeMigrations(guardDb, {
          migrations: [
            ...LATTICE_MIGRATIONS,
            { version: 6, name: '006-forbidden', sql: 'SELECT 1;' },
          ],
        }),
      ).toThrow(/reserved/i);
    } finally {
      guardDb.close();
    }
  });

  it('Section 53 lazy migration 007: keeps default v4 / legacy v5 / authority v6 unescalated, applies 007 atomically on demand, verifies checksum on reopen, and fences reads < 7', async () => {
    const buildId = await loadBuildIdentity();
    const targetReads5 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };
    const targetReads6 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 6 } } };
    const targetReads7 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 7 } } };

    // 1. Default startup keeps user_version = 4 and does NOT auto-apply optional migration 007.
    const dir = makeTmpDir();
    const db = trackDb(LatticeDb.open(dir));
    expect(LATTICE_OPTIONAL_MIGRATIONS.map((m) => m.version)).toEqual([7]);
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(readLatticeSchemaMarker(dir)).toMatchObject({ version: 7, minReader: 1, ignoredByOlder: true });
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads5).ok).toBe(true);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(true);

    // Reserved versions 5 and 6 are rejected by applyOptionalLatticeMigration.
    expect(() => applyOptionalLatticeMigration(db.rawDb, 5)).toThrow(/reserved/i);
    expect(() => applyOptionalLatticeMigration(db.rawDb, 6)).toThrow(/reserved/i);

    // 2. Legacy v5 feature keeps user_version = 4 and minReader = 5 (compatible with reads: 5 & reads: 6).
    db.markSqliteOnlyFeature('revision_annotations');
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(readLatticeSchemaMarker(dir)?.minReader).toBe(5);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads5).ok).toBe(true);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(true);

    // 3. Authority cutover keeps user_version = 6 and minReader = 6 (blocks reads: 5, compatible with 39df46ee reads: 6).
    db.markSqliteOnlyFeature('agents_sqlite');
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
    expect(readLatticeSchemaMarker(dir)?.minReader).toBe(6);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads5).ok).toBe(false);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(true);

    // 4. Lazy migration 007 applies atomically, adds provenance columns + index, records checksum, and raises to v7.
    const applied = db.applyOptionalMigration(7);
    expect(applied).toEqual({ applied: true, version: 7, currentVersion: 7 });
    expect(db.applyOptionalMigration(7)).toEqual({ applied: false, version: 7, currentVersion: 7 });
    const cols = (db.rawDb.prepare('PRAGMA table_info(diff_annotations)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining([
      'origin_revision_ref',
      'origin_start_line',
      'origin_end_line',
      'reanchored_from_ref',
      'reanchored_at',
    ]));
    const idx = db.rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_diff_annotations_repo_rev_status'").get() as { name?: string } | undefined;
    expect(idx?.name).toBe('idx_diff_annotations_repo_rev_status');

    db.markSqliteOnlyFeature('revision_annotation_provenance');
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
    expect(readLatticeSchemaMarker(dir)?.minReader).toBe(7);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(false);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads7).ok).toBe(true);
    db.close();

    // 5. Reopening with deleted schema.json rebuilds minReader: 7 from schema_migrations v7 + metadata;
    //    tampering with v7 checksum in schema_migrations is rejected on reopen!
    fs.unlinkSync(latticeSchemaMarkerPath(dir));
    const reopened = trackDb(LatticeDb.open(dir));
    expect(readLatticeSchemaMarker(dir)).toMatchObject({
      version: 7,
      minReader: 7,
      ignoredByOlder: false,
    });
    expect(readLatticeSchemaMarker(dir)?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');

    reopened.transaction((raw) => {
      raw.prepare("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 7").run();
    });
    reopened.close();
    expectedCode(() => LatticeDb.open(dir), 'MIGRATION_FAILED');
  });

  it('Section 54 follow-up: applyOptionalMigration(7, { feature, onBeforeMigrationCommit }) enforces crash-safe schema.json ordering, clean rollback from v4 & v6, and refuses lowering committed v7 header', async () => {
    const buildId = await loadBuildIdentity();
    const targetReads5 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };
    const targetReads6 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 6 } } };
    const targetReads7 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 7 } } };

    const dir = makeTmpDir();
    const db = trackDb(LatticeDb.open(dir));
    db.markSqliteOnlyFeature('worktree_pool');
    db.markSqliteOnlyFeature('revision_annotations');
    const priorMarkerV5 = readLatticeSchemaMarker(dir);
    expect(priorMarkerV5).toMatchObject({
      store: 'lattice',
      minReader: 5,
      ignoredByOlder: false,
    });
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads5).ok).toBe(true);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(true);

    // 1. Crash BEFORE SQLite commit from legacy v5/user_version=4:
    //    - inside onBeforeMigrationCommit, schema.json MUST ALREADY be durably at minReader: 7, ignoredByOlder: false
    //    - after throw, SQLite stays at user_version = 4 with NO origin_revision_ref column, AND schema.json cleanly restores to priorMarkerV5!
    let sawV7MarkerBeforeCommitFromV4 = false;
    expectedCode(() => {
      db.applyOptionalMigration(7, {
        feature: 'revision_annotation_provenance',
        onBeforeMigrationCommit: (version) => {
          expect(version).toBe(7);
          const preCommitMarker = readLatticeSchemaMarker(dir);
          expect(preCommitMarker).toMatchObject({
            minReader: 7,
            ignoredByOlder: false,
          });
          expect(preCommitMarker?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');
          const transitionBeforeCommit = readOptionalMigrationTransition(dir);
          expect(transitionBeforeCommit.present).toBe(true);
          expect(transitionBeforeCommit.record).toMatchObject({
            version: 1,
            migrationVersion: 7,
            feature: 'revision_annotation_provenance',
            state: 'migrating',
            priorUserVersion: 4,
          });
          sawV7MarkerBeforeCommitFromV4 = true;
          throw new Error('Injected crash before migration 007 commit (from user_version 4)');
        },
      });
    }, 'MIGRATION_FAILED');
    expect(sawV7MarkerBeforeCommitFromV4).toBe(true);
    expect(fs.existsSync(optionalMigrationTransitionPath(dir))).toBe(false);

    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    const colsAfterFailV4 = (db.rawDb.prepare('PRAGMA table_info(diff_annotations)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(colsAfterFailV4).not.toContain('origin_revision_ref');
    expect(db.rawDb.prepare('SELECT 1 FROM schema_migrations WHERE version = 7').get()).toBeUndefined();
    const restoredMarkerV5 = readLatticeSchemaMarker(dir);
    expect(restoredMarkerV5).toEqual(priorMarkerV5);
    expect(restoredMarkerV5?.sqliteOnlyFeatures).not.toContain('revision_annotation_provenance');
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads5).ok).toBe(true);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(true);

    // 2. Crash BEFORE SQLite commit from authoritative v6/user_version=6:
    //    - inside onBeforeMigrationCommit, schema.json MUST ALREADY be at minReader: 7, ignoredByOlder: false
    //    - after throw, SQLite stays at user_version = 6 with NO origin_revision_ref column, AND schema.json cleanly restores to priorMarkerV6 (minReader: 6)!
    db.markSqliteOnlyFeature('agents_sqlite');
    const priorMarkerV6 = readLatticeSchemaMarker(dir);
    expect(priorMarkerV6).toMatchObject({
      store: 'lattice',
      minReader: 6,
      ignoredByOlder: false,
    });
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads5).ok).toBe(false);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(true);

    let sawV7MarkerBeforeCommitFromV6 = false;
    expectedCode(() => {
      db.applyOptionalMigration(7, {
        feature: 'revision_annotation_provenance',
        onBeforeMigrationCommit: (version) => {
          expect(version).toBe(7);
          const preCommitMarker = readLatticeSchemaMarker(dir);
          expect(preCommitMarker).toMatchObject({
            minReader: 7,
            ignoredByOlder: false,
          });
          expect(preCommitMarker?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');
          sawV7MarkerBeforeCommitFromV6 = true;
          throw new Error('Injected crash before migration 007 commit (from user_version 6)');
        },
      });
    }, 'MIGRATION_FAILED');
    expect(sawV7MarkerBeforeCommitFromV6).toBe(true);

    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
    const colsAfterFailV6 = (db.rawDb.prepare('PRAGMA table_info(diff_annotations)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(colsAfterFailV6).not.toContain('origin_revision_ref');
    expect(db.rawDb.prepare('SELECT 1 FROM schema_migrations WHERE version = 7').get()).toBeUndefined();
    const restoredMarkerV6 = readLatticeSchemaMarker(dir);
    expect(restoredMarkerV6).toEqual(priorMarkerV6);
    expect(restoredMarkerV6?.sqliteOnlyFeatures).toContain('agents_sqlite');
    expect(restoredMarkerV6?.sqliteOnlyFeatures).not.toContain('revision_annotation_provenance');
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads5).ok).toBe(false);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(true);

    // 3. Successful atomic commit raises schema.json BEFORE SQLite commit and persists migration 007 + metadata atomically.
    let sawV7MarkerBeforeSuccessCommit = false;
    const applied = db.applyOptionalMigration(7, {
      feature: 'revision_annotation_provenance',
      onBeforeMigrationCommit: (version) => {
        expect(version).toBe(7);
        expect(readLatticeSchemaMarker(dir)).toMatchObject({
          minReader: 7,
          ignoredByOlder: false,
        });
        sawV7MarkerBeforeSuccessCommit = true;
      },
    });
    expect(sawV7MarkerBeforeSuccessCommit).toBe(true);
    expect(applied).toEqual({ applied: true, version: 7, currentVersion: 7 });
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
    const colsAfterCommit = (db.rawDb.prepare('PRAGMA table_info(diff_annotations)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(colsAfterCommit).toContain('origin_revision_ref');
    const metaFeaturesRow = db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'sqlite_only_features'").get() as { value: string };
    expect(JSON.parse(metaFeaturesRow.value)).toContain('revision_annotation_provenance');
    expect(readLatticeSchemaMarker(dir)).toMatchObject({ minReader: 7, ignoredByOlder: false });
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(false);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads7).ok).toBe(true);

    // 4. After migration 007 commits, restoreSchemaCompatibilityBoundary MUST REFUSE to lower PRAGMA user_version = 7
    //    or schema.json minReader: 7 even when passed an earlier priorUserVersion: 4 / priorMarkerV5!
    const restoreAttempt = db.restoreSchemaCompatibilityBoundary({
      removedFeature: 'agents_sqlite',
      priorMarker: priorMarkerV5,
      priorUserVersion: 4,
    });
    expect(restoreAttempt.restored).toBe(false);
    expect(restoreAttempt.retainedMinReader).toBe(7);
    expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
    const markerAfterRestore = readLatticeSchemaMarker(dir);
    expect(markerAfterRestore).toMatchObject({ minReader: 7, ignoredByOlder: false });
    expect(markerAfterRestore?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(false);
    expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads7).ok).toBe(true);
    db.close();

    const reopened = trackDb(LatticeDb.open(dir));
    expect(Number((reopened.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
    expect(readLatticeSchemaMarker(dir)?.minReader).toBe(7);
    expect(fs.existsSync(optionalMigrationTransitionPath(dir))).toBe(false);
    reopened.close();
  });

  it('BB-5: recovers true abrupt marker-only interruptions (no catch unwind) from legacy v5/header-4 and authoritative v6/header-6 fixtures, completes post-commit journals, fails closed on orphan/corrupt/partial-DDL states, and enforces maxAppliedMigration floor on disk (b4 P3)', async () => {
    const buildId = await loadBuildIdentity();
    const targetReads5 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };
    const targetReads6 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 6 } } };
    const targetReads7 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 7 } } };
    const ts = '2026-12-08T01:00:00.000Z';

    const seedFixture = (kind: 'v5' | 'v6') => {
      const dir = makeTmpDir();
      const db = LatticeDb.open(dir);
      db.markSqliteOnlyFeature('worktree_pool');
      db.markSqliteOnlyFeature('revision_annotations');
      if (kind === 'v6') {
        db.markSqliteOnlyFeature('agents_sqlite');
      }
      db.close();
      const priorMarker = readLatticeSchemaMarker(dir)!;
      const priorUserVersion = kind === 'v6' ? 6 : 4;
      return { dir, priorMarker, priorUserVersion };
    };

    // 1. TRUE abrupt pre-tx marker-only interruption WITH valid transition journal (NO catch unwind)
    //    from BOTH legacy v5/header-4 AND authoritative v6/header-6 fixtures:
    for (const kind of ['v5', 'v6'] as const) {
      const { dir, priorMarker, priorUserVersion } = seedFixture(kind);

      // Write exact abrupt-crash on-disk files directly (transition journal + conservatively raised v7 schema.json;
      // SQLite never ran migration 007 DDL, has no schema_migrations row 7, and stays at user_version 4 or 6).
      writeOptionalMigrationTransition(dir, {
        version: 1,
        migrationVersion: 7,
        feature: 'revision_annotation_provenance',
        state: 'migrating',
        priorMarker,
        priorUserVersion,
        startedAt: ts,
      });
      writeLatticeSchemaMarker(dir, {
        store: 'lattice',
        version: 7,
        minReader: 7,
        ignoredByOlder: false,
        writtenAt: ts,
        sqliteOnlyFeatures: [...(priorMarker.sqliteOnlyFeatures ?? []), 'revision_annotation_provenance'],
      });
      expect(fs.existsSync(path.join(dir, 'lattice', OPTIONAL_MIGRATION_TRANSITION_FILE))).toBe(true);

      // First reopen recovers cleanly to priorMarker without fabricating user_version=7!
      const recovered = trackDb(LatticeDb.open(dir));
      expect(recovered.readOnly).toBe(false);
      expect(Number((recovered.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(priorUserVersion);
      expect(recovered.rawDb.prepare('SELECT 1 FROM schema_migrations WHERE version = 7').get()).toBeUndefined();
      const cols = (recovered.rawDb.prepare('PRAGMA table_info(diff_annotations)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).not.toContain('origin_revision_ref');
      const metaRow = recovered.rawDb.prepare("SELECT value FROM metadata WHERE key = 'sqlite_only_features'").get() as { value: string };
      expect(JSON.parse(metaRow.value)).not.toContain('revision_annotation_provenance');
      expect(fs.existsSync(optionalMigrationTransitionPath(dir))).toBe(false);
      expect(readLatticeSchemaMarker(dir)).toEqual(priorMarker);
      expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads5).ok).toBe(kind === 'v5');
      expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(true);
      recovered.close();

      // Repeated reopen remains idempotent and preserves exact prior rollback boundary.
      const reopenedAgain = trackDb(LatticeDb.open(dir));
      expect(Number((reopenedAgain.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(priorUserVersion);
      expect(readLatticeSchemaMarker(dir)).toEqual(priorMarker);
      expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads5).ok).toBe(kind === 'v5');
      expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(true);
      reopenedAgain.close();
    }

    // 2. TRUE post-commit lingering transition journal (SQLite committed 007, process killed BEFORE removing journal):
    {
      const { dir, priorMarker, priorUserVersion } = seedFixture('v6');
      const db = LatticeDb.open(dir);
      db.applyOptionalMigration(7, { feature: 'revision_annotation_provenance' });
      db.close();

      // Simulate abrupt crash before journal removal (and even stale pre-sync v6 schema.json).
      writeLatticeSchemaMarker(dir, priorMarker);
      writeOptionalMigrationTransition(dir, {
        version: 1,
        migrationVersion: 7,
        feature: 'revision_annotation_provenance',
        state: 'migrating',
        priorMarker,
        priorUserVersion,
        startedAt: ts,
      });

      const completed = trackDb(LatticeDb.open(dir));
      expect(completed.readOnly).toBe(false);
      expect(Number((completed.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
      expect(completed.rawDb.prepare('SELECT 1 FROM schema_migrations WHERE version = 7').get()).toBeTruthy();
      expect(fs.existsSync(optionalMigrationTransitionPath(dir))).toBe(false);
      expect(readLatticeSchemaMarker(dir)).toMatchObject({ version: 7, minReader: 7, ignoredByOlder: false });
      expect(readLatticeSchemaMarker(dir)?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');
      expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads6).ok).toBe(false);
      expect(buildId.rollbackCompat(buildId.readSchemaStates(dir), targetReads7).ok).toBe(true);
      completed.close();
    }

    // 3a. Orphan v7 feature in schema.json WITHOUT transition journal (both v5 and v6 DBs) ->
    //     FAIL CLOSED with MIGRATION_RECOVERY_REQUIRED, NEVER fabricate user_version=7, NEVER lower schema.json!
    for (const kind of ['v5', 'v6'] as const) {
      const { dir, priorMarker, priorUserVersion } = seedFixture(kind);
      const orphanMarker = {
        store: 'lattice' as const,
        version: 7,
        minReader: 7,
        ignoredByOlder: false,
        writtenAt: ts,
        sqliteOnlyFeatures: [...(priorMarker.sqliteOnlyFeatures ?? []), 'revision_annotation_provenance'],
      };
      writeLatticeSchemaMarker(dir, orphanMarker);

      expectedCode(() => LatticeDb.open(dir), 'MIGRATION_RECOVERY_REQUIRED');
      // Verify schema.json was NOT lowered and SQLite was NOT mutated to user_version=7 or metadata!
      expect(readLatticeSchemaMarker(dir)).toEqual(orphanMarker);
      const ro = trackDb(LatticeDb.open(dir, { readOnly: true }));
      expect(Number((ro.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(priorUserVersion);
      expect(ro.rawDb.prepare('SELECT 1 FROM schema_migrations WHERE version = 7').get()).toBeUndefined();
      const metaRow = ro.rawDb.prepare("SELECT value FROM metadata WHERE key = 'sqlite_only_features'").get() as { value: string };
      expect(JSON.parse(metaRow.value)).not.toContain('revision_annotation_provenance');
      ro.close();
    }

    // 3b. Orphan minReader=7 in schema.json without naming revision_annotation_provenance and without journal -> FAIL CLOSED!
    {
      const { dir, priorMarker } = seedFixture('v5');
      const orphanMin7 = {
        ...priorMarker,
        version: 7,
        minReader: 7,
        writtenAt: ts,
      };
      writeLatticeSchemaMarker(dir, orphanMin7);
      expectedCode(() => LatticeDb.open(dir), 'MIGRATION_RECOVERY_REQUIRED');
      expect(readLatticeSchemaMarker(dir)).toEqual(orphanMin7);
      const ro = trackDb(LatticeDb.open(dir, { readOnly: true }));
      expect(Number((ro.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      ro.close();
    }

    // 3c. Corrupt/unreadable optional-migration-transition.json -> FAIL CLOSED, retain conservative fence & journal!
    {
      const { dir, priorMarker } = seedFixture('v5');
      const fencedMarker = {
        store: 'lattice' as const,
        version: 7,
        minReader: 7,
        ignoredByOlder: false,
        writtenAt: ts,
        sqliteOnlyFeatures: [...(priorMarker.sqliteOnlyFeatures ?? []), 'revision_annotation_provenance'],
      };
      writeLatticeSchemaMarker(dir, fencedMarker);
      const journalPath = optionalMigrationTransitionPath(dir);
      fs.writeFileSync(journalPath, '{corrupt-transition-json', 'utf8');

      expectedCode(() => LatticeDb.open(dir), 'MIGRATION_RECOVERY_REQUIRED');
      expect(readLatticeSchemaMarker(dir)).toEqual(fencedMarker);
      expect(fs.readFileSync(journalPath, 'utf8')).toBe('{corrupt-transition-json');
      const ro = trackDb(LatticeDb.open(dir, { readOnly: true }));
      expect(Number((ro.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      ro.close();
    }

    // 3d. Partial DDL mismatch (origin_revision_ref column present without schema_migrations row 7, even WITH journal) -> FAIL CLOSED!
    {
      const { dir, priorMarker, priorUserVersion } = seedFixture('v5');
      const raw = new DatabaseSync(path.join(dir, 'lattice', 'lattice.sqlite'));
      raw.exec('ALTER TABLE diff_annotations ADD COLUMN origin_revision_ref TEXT;');
      raw.close();
      const fencedMarker = {
        store: 'lattice' as const,
        version: 7,
        minReader: 7,
        ignoredByOlder: false,
        writtenAt: ts,
        sqliteOnlyFeatures: [...(priorMarker.sqliteOnlyFeatures ?? []), 'revision_annotation_provenance'],
      };
      writeLatticeSchemaMarker(dir, fencedMarker);
      writeOptionalMigrationTransition(dir, {
        version: 1,
        migrationVersion: 7,
        feature: 'revision_annotation_provenance',
        state: 'migrating',
        priorMarker,
        priorUserVersion,
        startedAt: ts,
      });

      expectedCode(() => LatticeDb.open(dir), 'MIGRATION_RECOVERY_REQUIRED');
      expect(readLatticeSchemaMarker(dir)).toEqual(fencedMarker);
      expect(fs.existsSync(optionalMigrationTransitionPath(dir))).toBe(true);
    }

    // 4. b4-verifier P3: restoreSchemaCompatibilityBoundary enforces maxAppliedMigration floor directly on schema.json on disk!
    {
      const { dir, priorMarker } = seedFixture('v5');
      const db = trackDb(LatticeDb.open(dir));
      // Apply migration 007 without feature metadata, then attempt restoreSchemaCompatibilityBoundary with v5 priorMarker.
      expect(db.applyOptionalMigration(7)).toEqual({ applied: true, version: 7, currentVersion: 7 });
      const res = db.restoreSchemaCompatibilityBoundary({
        removedFeature: 'agents_sqlite',
        priorMarker,
        priorUserVersion: 4,
      });
      expect(res.restored).toBe(false);
      expect(res.retainedMinReader).toBe(7);
      expect(readLatticeSchemaMarker(dir)?.minReader).toBe(7);
      expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
      db.close();
    }
  });
});
