import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import { startServer } from '../start.js';
import { readLatticeSchemaMarker } from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import { RoomService } from './rooms.js';
import {
  exportSqliteRoomsToJson,
  isRoomsCompareEnabled,
  isRoomsSqliteEnabled,
} from './rooms-storage.js';
import {
  COMPARE_DEFAULT_MAX_HISTORY,
  COMPARE_DEFAULT_MAX_WARNINGS,
  COMPARE_MAX_PENDING,
  ROOMS_COMPARE_KINDS,
  RoomsDeliveryComparator,
  type RoomDeliveryComparisonEntry,
  type RoomsCompareKind,
} from './rooms-compare.js';
import { importLegacyRoomsState, prepareRoomsShadowBackup } from './rooms-sqlite.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { submitLikeARuntime, waitFor } from '../__tests__/helpers.js';

const FAKE_IDENTITY: OwnedProcessIdentity = { pid: 700777, createdAt: '133700000000000777', executable: 'C:\\synthetic\\bc-rooms.exe' };

class InProcessScriptedRuntime implements RuntimeAdapter {
  id = 'bc-rooms-scripted';
  replies: string[] = [];
  constructor(readonly provider: Backend) {}
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    let exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    const exited = new Promise<void>((r) => { exit = r; });
    sink.process?.(FAKE_IDENTITY);
    const submitted = submitLikeARuntime(
      sink,
      (error) => { finish({ state: 'failed', error }); exit(); },
      () => { sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); },
    );
    void submitted.then((ok) => {
      if (!ok) return;
      const reply = this.replies.shift() ?? `${this.provider} reply`;
      sink.event({ kind: 'text', text: reply, nativeTurnId: `turn-${spec.actionId}` });
      finish({ state: 'finished' });
      exit();
    });
    return {
      generation: spec.generation!,
      done,
      exited,
      cleanupCause: () => 'cooperative',
      close: async () => { finish({ state: 'unknown' }); exit(); },
      interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; },
    };
  }
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix = 'lattice-bc-rooms-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function makeAppHarness(opts: {
  dataDir?: string;
  projectDir?: string;
  roomsSqlite?: boolean;
  roomsCompare?: boolean;
  shadowDb?: boolean;
} = {}) {
  const root = opts.dataDir ? path.dirname(opts.dataDir) : makeTmpDir('lattice-bc-rooms-app-');
  const dataDir = opts.dataDir ?? path.join(root, 'data');
  const projectDir = opts.projectDir ?? path.join(root, 'project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const config = loadConfig({ dataDir, port: 49234, roots: [projectDir] });
  const ctx: AppContext = createContext(config, {
    seedReal: false,
    discoverVault: false,
    nativeHostFlags: {
      shadowDb: opts.shadowDb ?? true,
      roomsSqlite: opts.roomsSqlite ?? false,
      roomsCompare: opts.roomsCompare ?? false,
    },
  });
  if (!ctx.store.state.projects.some((p) => p.id === 'proj_bc_rooms')) {
    ctx.store.state.projects.push({ id: 'proj_bc_rooms', name: 'BC Rooms Project', rootPath: projectDir, archived: false } as any);
  }
  const managed = ctx.agents.managed!;
  const existing = managed.all();
  const cs = existing.find((s) => s.provider === 'claude') ?? managed.create({
    provider: 'claude',
    projectId: 'proj_bc_rooms',
    cwd: projectDir,
    idempotencyKey: randomUUID(),
    config: { model: 'fixture', policy: 'review', trustRuntime: true },
  });
  const xs = existing.find((s) => s.provider === 'codex') ?? managed.create({
    provider: 'codex',
    projectId: 'proj_bc_rooms',
    cwd: projectDir,
    idempotencyKey: randomUUID(),
    config: { model: 'fixture', policy: 'review', trustRuntime: true },
  });

  const stop = async () => {
    await ctx.rooms.stop();
    ctx.orchestration.stop();
    await ctx.tokenSessions?.stop();
    await ctx.nativeHosts?.stop();
  };
  cleanups.push(stop);

  return { root, dataDir, projectDir, config, ctx, managed, cs, xs, stop };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('Part B bc-rooms regression tests (LATTICE_NATIVE_ROOMS_SQLITE + LATTICE_NATIVE_ROOMS_COMPARE)', () => {
  it('B1.1: enforces one-way door guard, bounded cutover snapshot, verified reverse export, and re-entry import of newer JSON writes', async () => {
    const root = makeTmpDir('lattice-b1-door-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    // Step 1: Legacy JSON creates initial rooms.json
    const hJson = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: true });
    const room = hJson.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Continuity Room',
      claudeSessionId: hJson.cs.id,
      codexSessionId: hJson.xs.id,
    });
    hJson.ctx.rooms.send(room.room.id, { idempotencyKey: randomUUID(), text: 'msg-from-json-1', quiet: true });
    const roomsJsonPath = path.join(dataDir, 'rooms', 'rooms.json');
    const originalJsonBytes = fs.readFileSync(roomsJsonPath);
    await hJson.stop();

    // Step 2: Turn LATTICE_NATIVE_ROOMS_SQLITE=on with shadowDb: true -> takes bounded atomic cutover snapshot & writes dual authority markers
    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    await hSql.ctx.nativeHosts!.start();
    const authorityOn = (hSql.ctx.rooms as any).getAuthoritySummary?.();
    expect(authorityOn).toMatchObject({ backend: 'sqlite', authoritativeStore: 'sqlite' });
    expect(authorityOn?.cutoverSnapshotPath).toBeTruthy();
    expect(fs.existsSync(authorityOn.cutoverSnapshotPath)).toBe(true);
    expect(fs.readFileSync(authorityOn.cutoverSnapshotPath).equals(originalJsonBytes)).toBe(true);

    // Commit a new message exclusively in SQLite mode
    hSql.ctx.rooms.send(room.room.id, { idempotencyKey: randomUUID(), text: 'msg-from-sqlite-2', quiet: true });
    const authorityFile = path.join(dataDir, 'rooms', 'sqlite-authority.json');
    expect(fs.existsSync(authorityFile)).toBe(true);
    const persistedMarker = JSON.parse(fs.readFileSync(authorityFile, 'utf8'));
    expect(persistedMarker.authoritative).toBe(true);
    const dbMeta = hSql.ctx.nativeHosts!.persistence!.db.rawDb
      .prepare("SELECT value FROM metadata WHERE key = 'rooms_sqlite_authoritative'")
      .get() as { value?: string } | undefined;
    expect(dbMeta?.value).toBe('1');
    await hSql.stop();

    // Step 3: Turn LATTICE_NATIVE_ROOMS_SQLITE back OFF without exporting -> MUST REFUSE silently serving stale rooms.json
    const hRefused = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: true });
    expect(hRefused.ctx.rooms.list()).toEqual([]);
    expect(hRefused.ctx.rooms.readOnlyReason).toMatch(/SQLite/i);
    expect(hRefused.ctx.rooms.readOnlyReason).toMatch(/export/i);
    expect(() => hRefused.ctx.rooms.send(room.room.id, { idempotencyKey: randomUUID(), text: 'should fail', quiet: true })).toThrow(/SQLite|export/i);
    const refusedSummary = hRefused.ctx.rooms.getAuthoritySummary();
    expect(refusedSummary).toMatchObject({
      backend: 'json',
      authoritativeStore: 'refused-rollback',
    });
    expect(refusedSummary.rollbackRefusedReason).toMatch(/export/i);
    await hRefused.stop();

    // Even if rooms/sqlite-authority.json is accidentally deleted, read-only SQLite metadata probe STILL refuses rollback!
    fs.rmSync(authorityFile, { force: true });
    const hRefusedNoFile = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: true });
    expect(hRefusedNoFile.ctx.rooms.readOnlyReason).toMatch(/SQLite/i);
    expect(hRefusedNoFile.ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
    await hRefusedNoFile.stop();

    // Step 4: Run explicit verified reverse export back to rooms.json
    const exported = exportSqliteRoomsToJson(dataDir);
    expect(exported.verifiedEquivalent).toBe(true);
    expect(exported.roomsCount).toBe(1);
    expect(exported.messagesCount).toBe(2);
    expect(exported.backupPath).toBeTruthy();
    expect(fs.existsSync(exported.backupPath)).toBe(true);
    const exportedBytes = fs.readFileSync(roomsJsonPath);
    expect(createHash('sha256').update(exportedBytes).digest('hex')).toBe(exported.sha256);

    // Step 5: Turn OFF after verified export -> succeeds cleanly with zero lost work, and accepts new JSON writes
    const hOffOk = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: true });
    expect(hOffOk.ctx.rooms.readOnlyReason).toBeUndefined();
    expect((hOffOk.ctx.rooms as any).getAuthoritySummary?.()).toMatchObject({
      backend: 'json',
      authoritativeStore: 'legacy-json',
      lastExportAt: exported.exportedAt,
    });
    expect(hOffOk.ctx.rooms.snapshot(room.room.id).messages.map((m) => m.text)).toEqual([
      'msg-from-json-1',
      'msg-from-sqlite-2',
    ]);
    hOffOk.ctx.rooms.send(room.room.id, { idempotencyKey: randomUUID(), text: 'msg-from-json-3-after-export', quiet: true });
    await hOffOk.stop();

    // Step 6: Switch LATTICE_NATIVE_ROOMS_SQLITE back ON again -> imports newer JSON writes (sha256 !== exportedJsonSha256)
    const hReentry = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    expect(hReentry.ctx.rooms.readOnlyReason).toBeUndefined();
    expect(hReentry.ctx.rooms.snapshot(room.room.id).messages.map((m) => m.text)).toEqual([
      'msg-from-json-1',
      'msg-from-sqlite-2',
      'msg-from-json-3-after-export',
    ]);
    await hReentry.stop();
  });

  it('B1.2: calls markSqliteOnlyFeature("rooms_sqlite") BEFORE committing authoritative SQLite writes while keeping shadow-only mirrors ignoredByOlder: true', async () => {
    // 1. Shadow-only mode (roomsSqlite: false, shadowDb: true): ignoredByOlder MUST stay true
    const hShadow = makeAppHarness({ roomsSqlite: false, shadowDb: true });
    await hShadow.ctx.nativeHosts!.start();
    const rShadow = hShadow.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Shadow Only Room',
      claudeSessionId: hShadow.cs.id,
      codexSessionId: hShadow.xs.id,
    });
    hShadow.ctx.rooms.send(rShadow.room.id, { idempotencyKey: randomUUID(), text: 'shadow msg', quiet: true });
    const shadowMarker = readLatticeSchemaMarker(hShadow.dataDir);
    expect(shadowMarker?.ignoredByOlder).toBe(true);
    expect(shadowMarker?.sqliteOnlyFeatures ?? []).not.toContain('rooms_sqlite');
    await hShadow.stop();

    // 2. Authoritative SQLite mode (roomsSqlite: true, shadowDb: true): BEFORE INSERT trigger proves marker is recorded BEFORE conversation insert!
    const hSql = makeAppHarness({ roomsSqlite: true, shadowDb: true });
    await hSql.ctx.nativeHosts!.start();
    const db = hSql.ctx.nativeHosts!.persistence!.db;
    db.rawDb.exec(`
      CREATE TRIGGER trg_require_rooms_sqlite_marker_before_conv_insert
      BEFORE INSERT ON conversations
      BEGIN
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM metadata
            WHERE key = 'sqlite_only_features'
              AND value LIKE '%rooms_sqlite%'
          )
          THEN RAISE(ABORT, 'rooms_sqlite downgrade marker missing before authoritative room write')
        END;
      END;
    `);

    const rSql = hSql.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Authoritative SQLite Room',
      claudeSessionId: hSql.cs.id,
      codexSessionId: hSql.xs.id,
    });
    expect(rSql.room.title).toBe('Authoritative SQLite Room');
    const authMarker = readLatticeSchemaMarker(hSql.dataDir);
    expect(authMarker?.ignoredByOlder).toBe(false);
    expect(authMarker?.sqliteOnlyFeatures).toContain('rooms_sqlite');
    await hSql.stop();
  });

  it('B1.3: never collides on WRITER_LOCKED between createContext and start.ts:271 when saving rooms with roomsSqlite + shadowDb', async () => {
    const h = makeAppHarness({ roomsSqlite: true, shadowDb: true });
    // Start nativeHosts (opens LatticePersistenceOwner & acquires writer lock), intentionally BEFORE any start.ts attachSharedSqlite call!
    await h.ctx.nativeHosts!.start();
    expect(h.ctx.nativeHosts!.persistence?.isOpen).toBe(true);

    // Room create & send MUST use the shared persistence owner without colliding on standalone LatticeDb.open!
    const created = h.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'No Writer Lock Collision Room',
      claudeSessionId: h.cs.id,
      codexSessionId: h.xs.id,
    });
    h.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'saved cleanly during boot window', quiet: true });
    expect(h.ctx.rooms.snapshot(created.room.id).messages.map((m) => m.text)).toEqual(['saved cleanly during boot window']);

    // Also verify full startServer boot path with roomsSqlite + shadowDb
    const root2 = makeTmpDir('lattice-b1-startserver-');
    const dataDir2 = path.join(root2, 'data');
    fs.mkdirSync(dataDir2, { recursive: true });
    const port = await freePort();
    let capturedCtx: AppContext | undefined;
    const service = await startServer({
      config: loadConfig({ dataDir: dataDir2, port }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, roomsSqlite: true },
      contextFactory: (cfg, opts) => {
        const c = createContext(cfg, opts);
        capturedCtx = c;
        return c;
      },
    });
    cleanups.push(() => service.stop());
    expect(capturedCtx!.rooms.storageBackend).toBe('sqlite');
    expect(capturedCtx!.nativeHosts!.persistence?.isOpen).toBe(true);
    await service.stop();
  });

  it('B1.4: persists room_schema_version in SQLite metadata and refuses newer-build room_schema_version read-only', async () => {
    const root = makeTmpDir('lattice-b1-schema-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    const h1 = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    const created = h1.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Schema Version Room',
      claudeSessionId: h1.cs.id,
      codexSessionId: h1.xs.id,
    });
    await h1.stop();

    // Verify room_schema_version was persisted, then bump it to 99 to simulate a newer build
    const db = LatticeDb.open(dataDir);
    try {
      const row = db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'room_schema_version'").get() as { value?: string } | undefined;
      expect(row?.value).toBe('2');
      db.transaction((raw) => {
        raw.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('room_schema_version', '99')").run();
      });
    } finally {
      db.close();
    }

    const h2 = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    expect(h2.ctx.rooms.readOnlyReason).toMatch(/newer Lattice Aspect/);
    expect(() => h2.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Should Refuse',
      claudeSessionId: h2.cs.id,
      codexSessionId: h2.xs.id,
    })).toThrow(/newer Lattice Aspect/);
    await h2.stop();

    // Confirm SQLite state remained untouched
    const verifyDb = LatticeDb.open(dataDir, { readOnly: true });
    try {
      const row = verifyDb.rawDb.prepare("SELECT value FROM metadata WHERE key = 'room_schema_version'").get() as { value?: string } | undefined;
      expect(row?.value).toBe('99');
      const conv = verifyDb.rawDb.prepare('SELECT COUNT(*) AS c FROM conversations').get() as { c: number };
      expect(conv.c).toBe(1);
    } finally {
      verifyDb.close();
    }
    void created;
  });

  it('B1.5: skips reading/copying rooms.json in ensurePreFirstCopyBackup when SQLite is authoritative', async () => {
    const root = makeTmpDir('lattice-b1-nojsonread-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    const h = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    await h.ctx.nativeHosts!.start();
    const created = h.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'SQLite Only Room',
      claudeSessionId: h.cs.id,
      codexSessionId: h.xs.id,
    });

    // Place a decoy rooms.json on disk AFTER SQLite is authoritative and spy on fs.copyFileSync / fs.readFileSync
    const decoyRoomsJson = path.join(dataDir, 'rooms', 'rooms.json');
    fs.mkdirSync(path.dirname(decoyRoomsJson), { recursive: true });
    fs.writeFileSync(decoyRoomsJson, '{"decoy":true}', 'utf8');

    const copySpy = vi.spyOn(fs, 'copyFileSync');
    const readSpy = vi.spyOn(fs, 'readFileSync');

    prepareRoomsShadowBackup(h.ctx.nativeHosts!.persistence!.db);
    h.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'no rooms.json read', quiet: true });

    const touchedCopy = copySpy.mock.calls.some((args) => String(args[0]).endsWith('rooms.json'));
    const touchedRead = readSpy.mock.calls.some((args) => String(args[0]).endsWith('rooms.json'));
    expect(touchedCopy).toBe(false);
    expect(touchedRead).toBe(false);
    expect(fs.existsSync(`${decoyRoomsJson}.pre-shadow-copy.bak`)).toBe(false);
    await h.stop();
  });

  it('B1.6: backfills missing team colour slots deterministically on startup in SQLite mode with shadowDb: true', async () => {
    const root = makeTmpDir('lattice-b1-colors-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    const h1 = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    await h1.ctx.nativeHosts!.start();
    const teamSnap = h1.ctx.rooms.teams.create({
      idempotencyKey: randomUUID(),
      name: 'SQLite Color Team',
      objective: 'Verify colour-slot backfill on SQLite',
      projectId: 'proj_bc_rooms',
      isolation: 'shared',
      participants: [
        { sessionId: h1.cs.id, handle: 'alpha', role: 'Reviewer' },
        { sessionId: h1.xs.id, handle: 'beta', role: 'Reviewer' },
      ],
    });
    const teamId = teamSnap.team.id;
    expect(h1.ctx.rooms.teams.snapshot(teamId).participants.map((p) => p.color)).toEqual([0, 1]);
    await h1.stop();

    // Strip color from SQLite rooms_store:aux to simulate legacy team data saved before slots existed
    const db = LatticeDb.open(dataDir);
    try {
      const auxRow = db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'rooms_store:aux'").get() as { value: string };
      const aux = JSON.parse(auxRow.value);
      for (const p of aux.teams[0].participants) delete p.color;
      db.transaction((raw) => {
        raw.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('rooms_store:aux', ?)").run(JSON.stringify(aux));
      });
    } finally {
      db.close();
    }

    // Reopen on SQLite + shadowDb: true -> backfills [0, 1] on startup and persists back to SQLite!
    const h2 = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    await h2.ctx.nativeHosts!.start();
    expect(h2.ctx.rooms.teams.snapshot(teamId).participants.map((p) => p.color)).toEqual([0, 1]);
    await h2.stop();

    // Verify persisted in SQLite metadata across restart
    const verifyDb = LatticeDb.open(dataDir, { readOnly: true });
    try {
      const auxRow = verifyDb.rawDb.prepare("SELECT value FROM metadata WHERE key = 'rooms_store:aux'").get() as { value: string };
      const aux = JSON.parse(auxRow.value);
      expect(aux.teams[0].participants.map((p: { color?: number }) => p.color)).toEqual([0, 1]);
    } finally {
      verifyDb.close();
    }
  });

  it('B1.7: resolves unified canonical agent ID matching deterministicId("agent", "session:" + sessionId) even for team rooms', () => {
    const dataDir = makeTmpDir('lattice-b1-agentid-');
    const db = LatticeDb.open(dataDir);
    cleanups.push(() => db.close());

    const createdAt = '2026-12-05T10:00:00.000Z';
    importLegacyRoomsState(db, {
      schemaVersion: 2,
      rooms: [
        {
          id: 'room_team_vec',
          key: 'k_vec',
          version: 2,
          title: 'Team Vector Room',
          cwd: dataDir,
          teamId: 'team_xyz',
          floor: 'open',
          ordering: 'parallel',
          revision: 1,
          defaultRecipients: ['p_alpha'],
          createdAt,
          updatedAt: createdAt,
          participants: [
            {
              id: 'p_alpha',
              handle: 'alpha',
              provider: 'claude',
              sessionId: 'ms-vector-01',
              cursor: 0,
            },
            {
              id: 'p_no_session',
              handle: 'fallback',
              provider: 'codex',
              sessionId: '',
              cursor: 0,
            },
          ],
        },
      ],
      messages: [
        {
          roomId: 'room_team_vec',
          seq: 1,
          author: 'p_alpha',
          text: 'canonical id check',
          at: createdAt,
        },
      ],
      deliveries: [],
      nextSeq: { room_team_vec: 2 },
    });

    const msgRow = db.rawDb.prepare('SELECT author_id FROM messages WHERE seq = 1').get() as { author_id: string };
    // Exact shared test vector from @bc-registry (#61): 'ms-vector-01' -> 'agent_485e3b04cdcea220'
    expect(msgRow.author_id).toBe('agent_485e3b04cdcea220');
    const agentRow = db.rawDb.prepare('SELECT id FROM agents WHERE id = ?').get('agent_485e3b04cdcea220') as { id?: string } | undefined;
    expect(agentRow?.id).toBe('agent_485e3b04cdcea220');

    // Empty sessionId falls back to team:<teamId>:participant:<participantId>
    const expectedFallback = `agent_${createHash('sha256').update('agent:team:team_xyz:participant:p_no_session').digest('hex').slice(0, 16)}`;
    const fallbackRow = db.rawDb.prepare('SELECT id FROM agents WHERE id = ?').get(expectedFallback) as { id?: string } | undefined;
    expect(fallbackRow?.id).toBe(expectedFallback);
  });

  it('B6: executes LATTICE_NATIVE_ROOMS_COMPARE asynchronously off send/settle with bounded queue, capped console.warn, and zero-body RoomsCompareSummary', async () => {
    const h = makeAppHarness({ roomsSqlite: false, roomsCompare: true, shadowDb: true });
    await h.ctx.nativeHosts!.start();
    const created = h.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Async Compare Room',
      claudeSessionId: h.cs.id,
      codexSessionId: h.xs.id,
    });

    const secretMessageBody = 'SUPER_SECRET_USER_BODY_SHOULD_NEVER_APPEAR_IN_SUMMARY_OR_WARN';

    // 1. Send returns synchronously BEFORE comparison runs (off synchronous send path! quiet: true -> zero provider turns)
    h.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: `@codex ${secretMessageBody}`, quiet: true });
    const summaryBeforeTick = h.ctx.rooms.getCompareSummary();
    expect(summaryBeforeTick).toBeDefined();
    expect(summaryBeforeTick.enabled).toBe(true);
    expect(summaryBeforeTick.comparisonsRun).toBe(0);

    // Wait for async setImmediate drain
    await new Promise((r) => setTimeout(r, 50));
    const summaryAfterTick = h.ctx.rooms.getCompareSummary();
    expect(summaryAfterTick.comparisonsRun).toBe(1);
    expect(summaryAfterTick.diffsFound).toBe(0);

    // 2. Bounded queue (MAX_PENDING = 32) + capped warnings + zero message bodies in summary/logs
    const warnLines: string[] = [];
    const comp = new RoomsDeliveryComparator({
      log: (line) => warnLines.push(line),
      maxHistory: 10,
      maxPending: 32,
      maxWarnings: 5,
    });
    cleanups.push(() => comp.close());

    const roomObj = h.ctx.rooms.snapshot(created.room.id).room;
    // Enqueue 50 deliberate-diff sends synchronously without yielding -> must cap queue at 32 and count 18 dropped!
    for (let i = 0; i < 50; i += 1) {
      comp.enqueueSendComparison({
        room: roomObj,
        floor: 'open',
        pausedParticipantIds: new Set<string>(),
        watcherParticipantIds: new Set<string>(),
        request: {
          idempotencyKey: `burst-${i}`,
          text: `@codex ${secretMessageBody} #${i}`,
        },
        legacy: {
          ok: true,
          recipients: ['claude'], // deliberate mismatch vs engine's ['codex']
          externalMentions: [],
          body: `${secretMessageBody} #${i}`,
          choice: false,
        },
      });
    }

    await comp.drain();
    const compSummary = comp.getCompareSummary();
    expect(compSummary.enabled).toBe(true);
    expect(compSummary.comparisonsRun).toBe(32);
    expect(compSummary.dropped).toBe(18);
    expect(compSummary.diffsFound).toBe(32);
    expect(compSummary.lastDiffAt).toBeTruthy();
    expect(compSummary.recentDiffs.length).toBeLessThanOrEqual(10);

    // Warning output strictly capped (5 warnings + 1 cap notice = at most 6 lines)
    expect(warnLines.length).toBeLessThanOrEqual(6);
    expect(comp.stats().suppressedWarnings).toBe(27);
    expect(JSON.stringify(compSummary)).not.toContain(secretMessageBody);
    expect(warnLines.join('\n')).not.toContain(secretMessageBody);

    await h.stop();

    // 3. Real RoomService.settle() open-floor path runs compare asynchronously & drains cleanly on stop()
    const settleRoot = makeTmpDir('lattice-b6-settle-');
    const settleData = path.join(settleRoot, 'data');
    const settleProj = path.join(settleRoot, 'project');
    fs.mkdirSync(settleData, { recursive: true });
    fs.mkdirSync(settleProj, { recursive: true });
    const settleCfg = loadConfig({ dataDir: settleData, port: 49235, roots: [settleProj] });
    const settleCtx = createContext(settleCfg, { seedReal: false, discoverVault: false });
    await settleCtx.rooms.stop();
    settleCtx.store.state.projects.push({ id: 'proj_settle', name: 'Settle Compare', rootPath: settleProj, archived: false } as any);
    const fakeClaude = new InProcessScriptedRuntime('claude');
    const fakeCodex = new InProcessScriptedRuntime('codex');
    fakeClaude.replies.push('hello from claude');
    fakeCodex.replies.push('(no reply)');
    const fakeManaged = new ManagedSessions({
      config: settleCfg,
      store: settleCtx.store,
      providers: settleCtx.providers,
      operations: settleCtx.orchestration.store,
      files: settleCtx.files,
      notes: settleCtx.notes,
      adapters: { claude: fakeClaude, codex: fakeCodex },
      checkWriter: async () => undefined,
      inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector,
    });
    const mClaude = fakeManaged.create({ provider: 'claude', projectId: 'proj_settle', cwd: settleProj, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const mCodex = fakeManaged.create({ provider: 'codex', projectId: 'proj_settle', cwd: settleProj, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const settleRooms = new RoomService({
      dataDir: settleData,
      managed: fakeManaged,
      drafts: settleCtx.drafts,
      files: settleCtx.files,
      notes: settleCtx.notes,
      projects: () => settleCtx.store.state.projects,
      floor: 'open',
      tickMs: 25,
      compareEnabled: true,
    });
    settleRooms.start();
    cleanups.push(async () => {
      await settleRooms.stop();
      await fakeManaged.shutdown();
      fakeManaged.detachForQuit(false);
      settleCtx.orchestration.stop();
      await settleCtx.tokenSessions?.stop();
    });

    const settleRoom = settleRooms.create({
      idempotencyKey: randomUUID(),
      title: 'Settle Async Compare',
      claudeSessionId: mClaude.id,
      codexSessionId: mCodex.id,
    });
    settleRooms.send(settleRoom.room.id, { idempotencyKey: randomUUID(), text: '@claude please reply' });
    await waitFor(
      () => settleRooms.snapshot(settleRoom.room.id).deliveries.length >= 2
        && settleRooms.snapshot(settleRoom.room.id).deliveries.every((d) => d.state === 'finished'),
      10_000,
    );
    await settleRooms.stop();
    // stop() drained queued send + settle comparisons cleanly (1 send + 2 settles = 3 comparisons)
    const finalSummary = settleRooms.getCompareSummary();
    expect(finalSummary.comparisonsRun).toBeGreaterThanOrEqual(2);
    expect(finalSummary.diffsFound).toBe(0);
    expect(finalSummary.enabled).toBe(false);
  }, 30_000);

  it('defaults LATTICE_NATIVE_ROOMS_SQLITE OFF in v1 and v2, and LATTICE_NATIVE_ROOMS_COMPARE OFF in v1 and ON in v2 (reversible via off)', async () => {
    expect(isRoomsSqliteEnabled({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
    expect(isRoomsSqliteEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(false);
    expect(isRoomsCompareEnabled({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
    expect(isRoomsCompareEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
    expect(isRoomsCompareEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_ROOMS_COMPARE: 'off' })).toBe(false);

    const hDefault = makeAppHarness({ shadowDb: true });
    expect(hDefault.ctx.rooms.storageBackend).toBe('json');
    expect(hDefault.ctx.rooms.getAuthoritySummary()).toEqual({ backend: 'json', authoritativeStore: 'legacy-json' });
    expect(hDefault.ctx.rooms.getCompareSummary()).toEqual({ enabled: false, comparisonsRun: 0, diffsFound: 0, dropped: 0, recentDiffs: [] });
    await hDefault.stop();
  });
});

class ControllableScriptedRuntime implements RuntimeAdapter {
  id = 'bc-rooms-controllable';
  replies: string[] = [];
  holdNext = false;
  readonly held: Array<{ actionId: string; release: (reply?: string, state?: 'finished' | 'failed') => void }> = [];
  constructor(readonly provider: Backend) {}
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    let exit!: () => void;
    let settled = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    const exited = new Promise<void>((r) => { exit = r; });
    const complete = (state: 'finished' | 'failed' | 'interrupted' | 'unknown', reply?: string, error?: string) => {
      if (settled) return;
      settled = true;
      if (reply !== undefined) {
        sink.event({ kind: 'text', text: reply, nativeTurnId: `turn-${spec.actionId}` });
      }
      finish(error ? { state: 'failed', error } : { state });
      exit();
    };
    sink.process?.(FAKE_IDENTITY);
    const submitted = submitLikeARuntime(
      sink,
      (error) => { complete('failed', undefined, error); },
      () => { sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); },
    );
    const shouldHold = this.holdNext;
    void submitted.then((ok) => {
      if (!ok || settled) return;
      if (shouldHold) {
        this.held.push({
          actionId: spec.actionId,
          release: (reply, state = 'finished') => {
            const text = reply ?? this.replies.shift() ?? `${this.provider} reply`;
            complete(state, text);
          },
        });
        return;
      }
      const reply = this.replies.shift() ?? `${this.provider} reply`;
      complete('finished', reply);
    });
    return {
      generation: spec.generation!,
      done,
      exited,
      cleanupCause: () => 'cooperative',
      close: async () => { complete('unknown'); },
      interrupt: async () => { complete('interrupted'); return 'fixture'; },
    };
  }
}

function makeControlledRoomHarness(opts: {
  floor?: 'open' | 'addressed';
  compare?: RoomsDeliveryComparator;
  compareEnabled?: boolean;
  tickMs?: number;
} = {}) {
  const root = makeTmpDir('lattice-s2-rooms-cmp-');
  const dataDir = path.join(root, 'data');
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const cfg = loadConfig({ repoRoot: root, dataDir, port: 49236, roots: [projectDir] });
  const ctx = createContext(cfg, { seedReal: false, discoverVault: false });
  ctx.store.state.projects.push({ id: 'proj_s2', name: 'Stage 2 Compare', rootPath: projectDir, archived: false } as any);
  const rtClaude = new ControllableScriptedRuntime('claude');
  const rtCodex = new ControllableScriptedRuntime('codex');
  const rtGemini = new ControllableScriptedRuntime('gemini');
  const managed = new ManagedSessions({
    config: cfg,
    store: ctx.store,
    providers: ctx.providers,
    operations: ctx.orchestration.store,
    files: ctx.files,
    notes: ctx.notes,
    adapters: { claude: rtClaude, codex: rtCodex, gemini: rtGemini },
    checkWriter: async () => undefined,
    inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector,
  });
  const sClaude = managed.create({ provider: 'claude', projectId: 'proj_s2', cwd: projectDir, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const sCodex = managed.create({ provider: 'codex', projectId: 'proj_s2', cwd: projectDir, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const sGemini = managed.create({ provider: 'gemini', projectId: 'proj_s2', cwd: projectDir, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const rooms = new RoomService({
    dataDir: path.join(root, 'rooms'),
    managed,
    drafts: ctx.drafts,
    files: ctx.files,
    notes: ctx.notes,
    projects: () => ctx.store.state.projects,
    floor: opts.floor ?? 'open',
    tickMs: opts.tickMs ?? 25,
    ...(opts.compare ? { compare: opts.compare } : {}),
    ...(opts.compareEnabled !== undefined ? { compareEnabled: opts.compareEnabled } : {}),
  });
  cleanups.push(async () => {
    await rooms.stop();
    await ctx.rooms.stop();
    await managed.shutdown();
    managed.detachForQuit(false);
    ctx.orchestration.stop();
    await ctx.tokenSessions?.stop();
  });
  return { root, dataDir, projectDir, cfg, ctx, managed, rtClaude, rtCodex, rtGemini, sClaude, sCodex, sGemini, rooms };
}

describe('Stage 2 Candidate 1 rooms-compare expansion (admission, reservation, stop, cancel)', () => {
  it('S2-B1 (admission): compares parallel vs sequential ordering, busy exclusion, and paused/removed exclusion through real RoomService.admitReady()', async () => {
    const entries: RoomDeliveryComparisonEntry[] = [];
    const comp = new RoomsDeliveryComparator({ onComparison: (e) => entries.push(e) });
    cleanups.push(() => comp.close());

    const h = makeControlledRoomHarness({ floor: 'addressed', compare: comp, tickMs: 25 });
    h.rtClaude.holdNext = true;
    h.rtCodex.holdNext = true;
    h.rtGemini.holdNext = true;

    // 1. Sequential room: sending to both @claude and @codex must admit ONLY @claude first.
    const seqRoom = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Sequential Admit Room',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude' },
        { sessionId: h.sCodex.id, handle: 'codex' },
      ],
    });
    h.rooms.setOrdering(seqRoom.room.id, 'sequential');
    h.rooms.start();
    h.rooms.send(seqRoom.room.id, { idempotencyKey: randomUUID(), text: '@claude @codex sequential check' });
    await waitFor(() => h.rtClaude.held.length === 1, 5_000);
    await comp.drain();

    const seqAdmitEntries = entries.filter((e) => e.kind === 'admission' && e.roomId === seqRoom.room.id);
    expect(seqAdmitEntries.length).toBeGreaterThanOrEqual(1);
    expect(seqAdmitEntries.every((e) => e.matched)).toBe(true);
    expect(seqAdmitEntries[0]!.legacy.recipients).toEqual([seqRoom.participants[0]!.id]);
    expect(seqAdmitEntries[0]!.engine.recipients).toEqual([seqRoom.participants[0]!.id]);

    // 2. Parallel room while @claude is externally busy in seqRoom: admits @gemini ONLY (excludes busy @claude).
    const parRoom = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Parallel Busy Room',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude' },
        { sessionId: h.sGemini.id, handle: 'gemini' },
      ],
    });
    h.rooms.send(parRoom.room.id, { idempotencyKey: randomUUID(), text: '@claude @gemini parallel busy check' });
    await waitFor(() => h.rtGemini.held.length === 1, 5_000);
    await comp.drain();

    const parAdmitEntries = entries.filter((e) => e.kind === 'admission' && e.roomId === parRoom.room.id);
    expect(parAdmitEntries.length).toBeGreaterThanOrEqual(1);
    expect(parAdmitEntries.every((e) => e.matched)).toBe(true);
    const parGeminiId = parRoom.participants.find((p) => p.handle === 'gemini')!.id;
    expect(parAdmitEntries.some((e) => e.legacy.recipients.includes(parGeminiId) && e.engine.recipients.includes(parGeminiId))).toBe(true);

    // 3. Paused and removed participants excluded cleanly through real RoomService.admitReady()
    const teamSnap = h.rooms.teams.create({
      idempotencyKey: randomUUID(),
      name: 'Pause Admit Team',
      objective: 'Verify paused and removed participant exclusion during admission',
      projectId: 'proj_s2',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude', role: 'reviewer' },
        { sessionId: h.sCodex.id, handle: 'codex', role: 'builder' },
        { sessionId: h.sGemini.id, handle: 'gemini', role: 'tester' },
      ],
    });
    const teamRoomId = teamSnap.team.conversations[0]!;
    const teamCodex = teamSnap.team.participants.find((p) => p.handle === 'codex')!;
    const teamGemini = teamSnap.team.participants.find((p) => p.handle === 'gemini')!;
    // Release prior holds so sessions are idle
    h.rtClaude.holdNext = false;
    h.rtCodex.holdNext = false;
    h.rtGemini.holdNext = false;
    h.rtClaude.held.forEach((x) => x.release('done'));
    h.rtGemini.held.forEach((x) => x.release('done'));
    await waitFor(() => h.rooms.snapshot(seqRoom.room.id).deliveries.every((d) => d.state === 'finished'), 5_000);
    await waitFor(() => h.rooms.snapshot(parRoom.room.id).deliveries.every((d) => d.state === 'finished'), 5_000);

    // Queue deliveries to @claude (active) and @codex (paused) after removing @gemini
    await h.rooms.stop();
    h.rooms.teams.updateParticipant(teamSnap.team.id, teamCodex.id, { paused: true });
    h.rooms.teams.removeParticipant(teamSnap.team.id, teamGemini.id);
    h.rooms.send(teamRoomId, { idempotencyKey: randomUUID(), text: '@claude @codex check paused/removed' });
    h.rooms.start();
    await waitFor(() => {
      const ds = h.rooms.snapshot(teamRoomId).deliveries;
      const claudeD = ds.find((d) => d.participantId === teamSnap.team.participants.find((p) => p.handle === 'claude')!.id);
      const codexD = ds.find((d) => d.participantId === teamCodex.id);
      return claudeD?.state === 'finished' && codexD?.state === 'queued' && Boolean(codexD.waiting);
    }, 5_000);
    await comp.drain();
    expect(comp.getCompareSummary().diffsFound).toBe(0);

    // Removed participant exclusion verified directly via compareAdmissionDecision (matched when excluded)
    const teamRoomSnap = h.rooms.snapshot(teamRoomId).room;
    const removedMatch = comp.compareAdmissionDecision({
      phase: 'ready',
      room: teamRoomSnap,
      floor: 'addressed',
      pausedParticipantIds: new Set([teamCodex.id]),
      watcherParticipantIds: new Set(),
      sendingDeliveries: [],
      queuedDeliveries: [
        { id: 'd_paused', messageSeq: 2, participantId: teamCodex.id, state: 'queued', createdAt: '2026-12-06T00:00:01.000Z' },
        { id: 'd_removed', messageSeq: 2, participantId: teamGemini.id, state: 'queued', createdAt: '2026-12-06T00:00:02.000Z' },
      ],
      busyParticipantIds: new Set(),
      legacy: { chosen: [] },
    });
    expect(removedMatch?.kind).toBe('admission');
    expect(removedMatch?.matched).toBe(true);
    expect(comp.getCompareSummary().diffsFound).toBe(0);

    // 4. Deliberate mismatch records kind: 'admission' diff
    const seqSnap = h.rooms.snapshot(seqRoom.room.id).room;
    const mismatch = comp.compareAdmissionDecision({
      phase: 'ready',
      room: seqSnap,
      floor: 'addressed',
      pausedParticipantIds: new Set(),
      watcherParticipantIds: new Set(),
      sendingDeliveries: [],
      queuedDeliveries: [
        { id: 'd1', messageSeq: 1, participantId: seqSnap.participants[0]!.id, state: 'queued', createdAt: '2026-12-06T00:00:01.000Z' },
        { id: 'd2', messageSeq: 1, participantId: seqSnap.participants[1]!.id, state: 'queued', createdAt: '2026-12-06T00:00:02.000Z' },
      ],
      busyParticipantIds: new Set(),
      legacy: {
        // Deliberately wrong for a sequential room: claims both deliveries woke simultaneously
        chosen: [
          { deliveryId: 'd1', participantId: seqSnap.participants[0]!.id, messageSeq: 1 },
          { deliveryId: 'd2', participantId: seqSnap.participants[1]!.id, messageSeq: 1 },
        ],
      },
    });
    expect(mismatch).toBeDefined();
    expect(mismatch!.kind).toBe('admission');
    expect(mismatch!.matched).toBe(false);
    expect(comp.getCompareSummary().diffsFound).toBe(1);
    expect(comp.getCompareSummary().recentDiffs.at(-1)?.kind).toBe('admission');
  }, 20_000);

  it('S2-B2 (reservation): compares send, acceptShared (fresh + idempotent repeat), admit (queued->sending), and fanOut peer retargeting', async () => {
    const entries: RoomDeliveryComparisonEntry[] = [];
    const comp = new RoomsDeliveryComparator({ onComparison: (e) => entries.push(e) });
    cleanups.push(() => comp.close());

    const h = makeControlledRoomHarness({ floor: 'open', compare: comp, tickMs: 25 });
    const room = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Reservation Compare Room',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude' },
        { sessionId: h.sCodex.id, handle: 'codex' },
        { sessionId: h.sGemini.id, handle: 'gemini' },
      ],
    });

    // 1. send creates reservations
    const sendKey = randomUUID();
    h.rooms.send(room.room.id, { idempotencyKey: sendKey, text: '@claude @codex kickoff' });
    // Idempotent repeat of send must not create duplicate reservations
    h.rooms.send(room.room.id, { idempotencyKey: sendKey, text: '@claude @codex kickoff' });

    // 2. acceptShared fresh + idempotent repeat
    const sharedKey = `shared-run-${randomUUID()}`;
    const shared1 = h.rooms.acceptShared({ key: sharedKey, title: 'Shared Run', sessionId: h.sGemini.id, text: 'Run shared task' });
    const shared2 = h.rooms.acceptShared({ key: sharedKey, title: 'Shared Run', sessionId: h.sGemini.id, text: 'Run shared task' });
    expect(shared2).toEqual(shared1);

    await comp.drain();
    const preAdmitRes = entries.filter((e) => e.kind === 'reservation');
    expect(preAdmitRes.length).toBeGreaterThanOrEqual(3); // send + shared fresh + shared replay
    expect(preAdmitRes.every((e) => e.matched)).toBe(true);
    // Cancel the initial room's queued deliveries so fanRoom gets claude & codex immediately
    for (const d of h.rooms.snapshot(room.room.id).deliveries) {
      if (d.state === 'queued') await h.rooms.cancel(room.room.id, d.id);
    }

    // 3. admit (queued -> sending) + fanOut peer retargeting:
    //    Hold @gemini so @claude and @codex both finish and fan out to @gemini while @gemini's peer delivery is queued,
    //    triggering in-place peer retargeting in RoomService.fanOut and reservation_superseded in GroupCollaborationEngine!
    const fanRoom = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Retarget Room',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude' },
        { sessionId: h.sCodex.id, handle: 'codex' },
        { sessionId: h.sGemini.id, handle: 'gemini' },
      ],
    });
    h.rtClaude.holdNext = true;
    h.rtCodex.holdNext = true;
    h.rtGemini.holdNext = true;
    h.rtClaude.replies.push('claude first answer');
    h.rtCodex.replies.push('codex second answer');
    h.rtGemini.replies.push('(no reply)');
    h.rooms.send(fanRoom.room.id, { idempotencyKey: randomUUID(), text: '@claude @codex both answer' });
    h.rooms.start();
    // Wait until claude & codex are both sending (and sharedRun is holding gemini busy!)
    await waitFor(() => h.rtClaude.held.length >= 1 && h.rtCodex.held.length >= 1 && h.rtGemini.held.length >= 1, 5_000);
    // Finish claude -> queues peer delivery for gemini (which stays queued while gemini is busy in sharedRun)
    h.rtClaude.held.shift()!.release('claude first answer');
    await waitFor(() => {
      const ds = h.rooms.snapshot(fanRoom.room.id).deliveries;
      return ds.some((d) => d.peer && d.state === 'queued');
    }, 5_000);
    // Now finish codex -> retargets gemini's queued peer delivery!
    h.rtCodex.held.shift()!.release('codex second answer');
    await waitFor(() => {
      const ds = h.rooms.snapshot(fanRoom.room.id).deliveries;
      const codexD = ds.find((d) => d.participantId === fanRoom.participants[1]!.id && !d.peer);
      return codexD?.state === 'finished';
    }, 5_000);
    // Release gemini to finish cleanly
    h.rtGemini.holdNext = false;
    while (h.rtGemini.held.length > 0) h.rtGemini.held.shift()!.release('(no reply)');
    await comp.drain();

    const allResEntries = entries.filter((e) => e.kind === 'reservation');
    expect(allResEntries.length).toBeGreaterThanOrEqual(5);
    expect(allResEntries.every((e) => e.matched)).toBe(true);
    expect(comp.getCompareSummary().diffsFound).toBe(0);

    // 4. Deliberate mismatch records kind: 'reservation' diff (wrong orderingScope / hopDepth)
    const fanSnap = h.rooms.snapshot(fanRoom.room.id).room;
    const mismatch = comp.compareReservationDecision({
      operation: 'send',
      room: fanSnap,
      floor: 'open',
      pausedParticipantIds: new Set(),
      watcherParticipantIds: new Set(),
      priorLastSeq: 0,
      sendRequest: { idempotencyKey: 'res-mismatch-key', text: '@claude hello' },
      legacy: {
        ok: true,
        reservations: [
          {
            participantId: fanSnap.participants[0]!.id,
            triggerSeq: 1,
            hopDepth: 3, // deliberate mismatch vs engine hopDepth 0
            state: 'reserved',
            orderingScope: 'room', // deliberate mismatch vs parallel 'agent'
          },
        ],
      },
    });
    expect(mismatch).toBeDefined();
    expect(mismatch!.kind).toBe('reservation');
    expect(mismatch!.matched).toBe(false);
    expect(comp.getCompareSummary().diffsFound).toBe(1);
    expect(comp.getCompareSummary().recentDiffs.at(-1)?.kind).toBe('reservation');
  }, 20_000);

  it('S2-B3 (stop): compares archive, setFloor(addressed), cancelQueued, and interrupting a sending turn with zero post-stop wakes', async () => {
    const entries: RoomDeliveryComparisonEntry[] = [];
    const comp = new RoomsDeliveryComparator({ onComparison: (e) => entries.push(e) });
    cleanups.push(() => comp.close());

    const h = makeControlledRoomHarness({ floor: 'open', compare: comp, tickMs: 25 });

    // 1. archive() on idle room
    const archRoom = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Archive Stop Room',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude' },
        { sessionId: h.sCodex.id, handle: 'codex' },
      ],
    });
    h.rooms.archive(archRoom.room.id);

    // 2. setFloor({ floor: 'addressed' }) cancels queued peer deliveries while leaving non-peer intact
    const floorRoom = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Floor Stop Room',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude' },
        { sessionId: h.sCodex.id, handle: 'codex' },
      ],
    });
    h.rtClaude.replies.push('claude triggers peer');
    h.rtCodex.holdNext = true;
    // Occupy codex in another room so peer delivery stays queued
    const holdRoom = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Hold Codex Room',
      participants: [
        { sessionId: h.sCodex.id, handle: 'codex' },
        { sessionId: h.sGemini.id, handle: 'gemini' },
      ],
    });
    h.rooms.start();
    h.rooms.send(holdRoom.room.id, { idempotencyKey: randomUUID(), text: '@codex hold busy' });
    await waitFor(() => h.rtCodex.held.length === 1, 5_000);
    h.rooms.send(floorRoom.room.id, { idempotencyKey: randomUUID(), text: '@claude fanout to codex' });
    await waitFor(() => h.rooms.snapshot(floorRoom.room.id).deliveries.some((d) => d.peer && d.state === 'queued'), 5_000);
    h.rooms.setFloor(floorRoom.room.id, { floor: 'addressed' });
    expect(h.rooms.snapshot(floorRoom.room.id).deliveries.filter((d) => d.peer).every((d) => d.state === 'cancelled')).toBe(true);

    // 3. Interrupting a sending turn via rooms.cancel()
    const holdDelivery = h.rooms.snapshot(holdRoom.room.id).deliveries.find((d) => d.state === 'sending')!;
    await h.rooms.cancel(holdRoom.room.id, holdDelivery.id);
    await waitFor(() => h.rooms.snapshot(holdRoom.room.id).deliveries.every((d) => d.state !== 'sending'), 5_000);

    // 4. cancelQueued(teamId) cancels queued deliveries across team rooms
    await h.rooms.stop();
    const teamSnap = h.rooms.teams.create({
      idempotencyKey: randomUUID(),
      name: 'Cancel Queued Team',
      objective: 'Verify cancelQueued stop comparison',
      projectId: 'proj_s2',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude', role: 'reviewer' },
        { sessionId: h.sCodex.id, handle: 'codex', role: 'builder' },
      ],
    });
    h.rooms.send(teamSnap.team.conversations[0]!, { idempotencyKey: randomUUID(), text: '@claude @codex queued team work' });
    expect(h.rooms.cancelQueued(teamSnap.team.id)).toBe(2);

    await comp.drain();
    const stopEntries = entries.filter((e) => e.kind === 'stop');
    expect(stopEntries.length).toBeGreaterThanOrEqual(4);
    expect(stopEntries.every((e) => e.matched)).toBe(true);
    expect(comp.getCompareSummary().diffsFound).toBe(0);

    // 5. Deliberate mismatch records kind: 'stop' diff
    const floorSnap = h.rooms.snapshot(floorRoom.room.id).room;
    const mismatch = comp.compareStopDecision({
      trigger: 'floor_addressed',
      room: floorSnap,
      floor: 'open',
      pausedParticipantIds: new Set(),
      watcherParticipantIds: new Set(),
      lastSeq: 2,
      priorDeliveries: [
        { id: 'peer_d1', messageSeq: 2, participantId: floorSnap.participants[1]!.id, state: 'queued', peer: true, depth: 1, createdAt: '2026-12-06T00:00:01.000Z' },
      ],
      legacy: {
        ok: true,
        cancelledParticipantIds: [], // deliberate mismatch vs engine cancelling peer_d1
        remainingActiveCount: 1,
        postStopWakes: 1,
      },
    });
    expect(mismatch).toBeDefined();
    expect(mismatch!.kind).toBe('stop');
    expect(mismatch!.matched).toBe(false);
    expect(comp.getCompareSummary().diffsFound).toBe(1);
    expect(comp.getCompareSummary().recentDiffs.at(-1)?.kind).toBe('stop');
  }, 20_000);

  it('S2-B4 (cancel): compares rooms.cancel() (queued, sending, invalid-state CONFLICT, NOT_FOUND) and rooms.cancelOutside(activation)', async () => {
    const entries: RoomDeliveryComparisonEntry[] = [];
    const comp = new RoomsDeliveryComparator({ onComparison: (e) => entries.push(e) });
    cleanups.push(() => comp.close());

    const h = makeControlledRoomHarness({ floor: 'addressed', compare: comp, tickMs: 25 });
    const room = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Cancel Compare Room',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude' },
        { sessionId: h.sCodex.id, handle: 'codex' },
      ],
    });

    // 1. Cancel a queued delivery
    const snap1 = h.rooms.send(room.room.id, { idempotencyKey: randomUUID(), text: '@claude cancel queued' });
    const queuedId = snap1.deliveries[0]!.id;
    await h.rooms.cancel(room.room.id, queuedId);

    // 2. Cancelling an already-cancelled delivery throws CONFLICT (engine.cancelReservation also throws CONFLICT)
    await expect(h.rooms.cancel(room.room.id, queuedId)).rejects.toThrow(/Only a queued or running delivery/);

    // 3. Cancelling a missing delivery throws NOT_FOUND (engine.cancelReservation also throws NOT_FOUND)
    await expect(h.rooms.cancel(room.room.id, 'missing-delivery-id')).rejects.toThrow(/Room delivery not found/);

    // 4. Cancel a sending delivery
    h.rtCodex.holdNext = true;
    h.rooms.start();
    const snap2 = h.rooms.send(room.room.id, { idempotencyKey: randomUUID(), text: '@codex cancel sending' });
    const sendingId = snap2.deliveries.find((d) => d.messageSeq === 2)!.id;
    await waitFor(() => h.rtCodex.held.length === 1, 5_000);
    await h.rooms.cancel(room.room.id, sendingId);
    await waitFor(() => h.rooms.snapshot(room.room.id).deliveries.find((d) => d.id === sendingId)!.state !== 'sending', 5_000);

    // 5. cancelOutside(activation) via engine.cancelOutsideWatcher
    await h.rooms.stop();
    const teamSnap = h.rooms.teams.create({
      idempotencyKey: randomUUID(),
      name: 'Outside Cancel Team',
      objective: 'Verify cancelOutside compare against cancelOutsideWatcher',
      projectId: 'proj_s2',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude', role: 'reviewer' },
        { sessionId: h.sCodex.id, handle: 'codex', role: 'builder' },
      ],
    });
    h.rooms.outsideWatcherAllows = () => true;
    const activation = 'act-s2-cancel-outside';
    h.rooms.send(teamSnap.team.conversations[0]!, {
      idempotencyKey: randomUUID(),
      text: '@claude outside watcher event',
      outsideWatcher: { activation, sourceId: 'src_1', eventId: 'evt_1' },
    });
    h.rooms.cancelOutside(activation);

    await comp.drain();
    const cancelEntries = entries.filter((e) => e.kind === 'cancel');
    expect(cancelEntries.length).toBeGreaterThanOrEqual(5);
    expect(cancelEntries.every((e) => e.matched)).toBe(true);
    expect(comp.getCompareSummary().diffsFound).toBe(0);

    // 6. Deliberate mismatch records kind: 'cancel' diff
    const roomSnap = h.rooms.snapshot(room.room.id).room;
    const mismatch = comp.compareCancelDecision({
      operation: 'cancel_delivery',
      room: roomSnap,
      floor: 'addressed',
      pausedParticipantIds: new Set(),
      watcherParticipantIds: new Set(),
      priorDeliveries: [
        { id: 'deliv_q1', messageSeq: 1, participantId: roomSnap.participants[0]!.id, state: 'queued', createdAt: '2026-12-06T00:00:01.000Z' },
      ],
      targetDeliveryId: 'deliv_q1',
      legacy: {
        ok: false, // deliberate mismatch vs engine succeeding
        cancelledParticipantIds: [],
        errorCode: 'CONFLICT',
      },
    });
    expect(mismatch).toBeDefined();
    expect(mismatch!.kind).toBe('cancel');
    expect(mismatch!.matched).toBe(false);
    expect(comp.getCompareSummary().diffsFound).toBe(1);
    expect(comp.getCompareSummary().recentDiffs.at(-1)?.kind).toBe('cancel');
  }, 20_000);

  it('S2-B5 (non-blocking & shared bounds): throwing comparator never fails/delays legacy operations and >32 mixed-kind flood across all 6 kinds stays bounded with zero body/secret leaks', async () => {
    expect(ROOMS_COMPARE_KINDS).toEqual(['send', 'fanOut', 'admission', 'reservation', 'stop', 'cancel']);

    // 1. Throwing comparator: every enqueue method throws synchronously -> legacy RoomService MUST succeed cleanly
    const throwingComp = new RoomsDeliveryComparator();
    cleanups.push(() => throwingComp.close());
    vi.spyOn(throwingComp, 'enqueueSendComparison').mockImplementation(() => { throw new Error('send boom'); });
    vi.spyOn(throwingComp, 'enqueueSettleComparison').mockImplementation(() => { throw new Error('settle boom'); });
    vi.spyOn(throwingComp, 'enqueueAdmissionComparison').mockImplementation(() => { throw new Error('admission boom'); });
    vi.spyOn(throwingComp, 'enqueueReservationComparison').mockImplementation(() => { throw new Error('reservation boom'); });
    vi.spyOn(throwingComp, 'enqueueStopComparison').mockImplementation(() => { throw new Error('stop boom'); });
    vi.spyOn(throwingComp, 'enqueueCancelComparison').mockImplementation(() => { throw new Error('cancel boom'); });

    const h = makeControlledRoomHarness({ floor: 'open', compare: throwingComp, tickMs: 25 });
    const room = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Throwing Comparator Room',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude' },
        { sessionId: h.sCodex.id, handle: 'codex' },
      ],
    });
    const sent = h.rooms.send(room.room.id, { idempotencyKey: randomUUID(), text: '@claude must succeed' });
    expect(sent.deliveries).toHaveLength(1);
    await h.rooms.cancel(room.room.id, sent.deliveries[0]!.id);
    const shared = h.rooms.acceptShared({ key: `throw-shared-${randomUUID()}`, title: 'Throw Shared', sessionId: h.sGemini.id, text: 'works anyway' });
    expect(shared.deliveryId).toBeTruthy();
    h.rooms.setFloor(room.room.id, { floor: 'addressed' });
    h.rooms.archive(room.room.id);

    // 2. Shared bounded queue (MAX_PENDING = 32) across ALL 6 kinds: flood 48 mixed-kind deliberate diffs -> 32 run, 16 dropped
    const warnLines: string[] = [];
    const seenKinds = new Set<RoomsCompareKind>();
    const secretBody = 'TOP_SECRET_S2_MIXED_BODY_NEVER_LEAK';
    const secretToken = 'sk-ant-api03-mixedFloodSyntheticSecret1234567890';
    const floodComp = new RoomsDeliveryComparator({
      log: (line) => warnLines.push(line),
      onComparison: (entry) => seenKinds.add(entry.kind),
      maxPending: 32,
      maxHistory: 12,
      maxWarnings: 6,
    });
    cleanups.push(() => floodComp.close());

    const baseRoom = {
      id: 'room_flood_s2',
      title: 'Flood Room',
      ordering: 'sequential' as const,
      defaultRecipients: ['p_claude'],
      participants: [
        { id: 'p_claude', handle: 'claude', provider: 'claude' },
        { id: 'p_codex', handle: 'codex', provider: 'codex' },
      ],
    };

    // Enqueue 8 rounds x 6 kinds = 48 items synchronously without yielding
    for (let i = 0; i < 8; i += 1) {
      floodComp.enqueueSendComparison({
        room: baseRoom,
        floor: 'open',
        pausedParticipantIds: new Set(),
        watcherParticipantIds: new Set(),
        request: { idempotencyKey: `f-send-${i}`, text: `@codex ${secretBody} Bearer ${secretToken}` },
        legacy: { ok: true, recipients: ['p_claude'], externalMentions: [], body: secretBody, choice: false },
      });
      floodComp.enqueueSettleComparison({
        room: baseRoom,
        floor: 'open',
        pausedParticipantIds: new Set(),
        watcherParticipantIds: new Set(),
        priorMessages: [{ seq: 1, author: 'user', at: '2026-12-06T00:00:00.000Z' }],
        priorDeliveries: [],
        settlingDelivery: { id: `f-settle-${i}`, messageSeq: 1, participantId: 'p_claude', state: 'sending', depth: 6, peer: true, choice: true, createdAt: '2026-12-06T00:00:01.000Z' },
        outcome: 'finished',
        replyText: `${secretBody} Bearer ${secretToken}`,
        complete: true,
        legacy: { passed: false, postedReply: true, fanOutRecipients: ['p_codex'] },
      });
      floodComp.enqueueAdmissionComparison({
        phase: 'ready',
        room: baseRoom,
        floor: 'open',
        pausedParticipantIds: new Set(),
        watcherParticipantIds: new Set(),
        sendingDeliveries: [],
        queuedDeliveries: [
          { id: `f-a1-${i}`, messageSeq: 1, participantId: 'p_claude', state: 'queued', createdAt: '2026-12-06T00:00:01.000Z' },
          { id: `f-a2-${i}`, messageSeq: 1, participantId: 'p_codex', state: 'queued', createdAt: '2026-12-06T00:00:02.000Z' },
        ],
        busyParticipantIds: new Set(),
        legacy: {
          chosen: [
            { deliveryId: `f-a1-${i}`, participantId: 'p_claude', messageSeq: 1 },
            { deliveryId: `f-a2-${i}`, participantId: 'p_codex', messageSeq: 1 },
          ],
        },
      });
      floodComp.enqueueReservationComparison({
        operation: 'send',
        room: baseRoom,
        floor: 'open',
        pausedParticipantIds: new Set(),
        watcherParticipantIds: new Set(),
        priorLastSeq: 0,
        sendRequest: { idempotencyKey: `f-res-${i}`, text: `@claude ${secretBody}` },
        legacy: {
          ok: true,
          reservations: [{ participantId: 'p_claude', triggerSeq: 1, hopDepth: 5, state: 'reserved', orderingScope: 'agent' }],
        },
      });
      floodComp.enqueueStopComparison({
        trigger: 'floor_addressed',
        room: baseRoom,
        floor: 'open',
        pausedParticipantIds: new Set(),
        watcherParticipantIds: new Set(),
        lastSeq: 2,
        priorDeliveries: [{ id: `f-st-${i}`, messageSeq: 2, participantId: 'p_codex', state: 'queued', peer: true, depth: 1, createdAt: '2026-12-06T00:00:01.000Z' }],
        reason: `Stop with Bearer ${secretToken}`,
        legacy: { ok: true, cancelledParticipantIds: [], remainingActiveCount: 1, postStopWakes: 1 },
      });
      floodComp.enqueueCancelComparison({
        operation: 'cancel_delivery',
        room: baseRoom,
        floor: 'open',
        pausedParticipantIds: new Set(),
        watcherParticipantIds: new Set(),
        priorDeliveries: [{ id: `f-cn-${i}`, messageSeq: 1, participantId: 'p_claude', state: 'queued', createdAt: '2026-12-06T00:00:01.000Z' }],
        targetDeliveryId: `f-cn-${i}`,
        reason: `Cancel with Bearer ${secretToken}`,
        legacy: { ok: false, cancelledParticipantIds: [], errorCode: 'CONFLICT' },
      });
    }

    await floodComp.drain();
    const summary = floodComp.getCompareSummary();
    expect(summary.comparisonsRun).toBe(32);
    expect(summary.dropped).toBe(16);
    expect(summary.diffsFound).toBe(32);
    expect(summary.recentDiffs.length).toBeLessThanOrEqual(12);
    // All 6 kinds ran before the cap kicked in (first 5 rounds = 30 items covering all 6 kinds!)
    for (const k of ROOMS_COMPARE_KINDS) {
      expect(seenKinds.has(k)).toBe(true);
    }
    // Console warnings strictly capped (6 warnings + 1 cap notice = 7 max)
    expect(warnLines.length).toBeLessThanOrEqual(7);
    expect(floodComp.stats().suppressedWarnings).toBe(26);
    // Zero message bodies or synthetic secrets leaked in summary or warning logs
    expect(JSON.stringify(summary)).not.toContain(secretBody);
    expect(JSON.stringify(summary)).not.toContain(secretToken);
    expect(warnLines.join('\n')).not.toContain(secretBody);
    expect(warnLines.join('\n')).not.toContain(secretToken);
  }, 45_000);

  it('S2-B5b (default bounds): default-constructed comparator enforces queue=32, history=20, warnings=20 and counts dropped comparisons', async () => {
    expect(COMPARE_MAX_PENDING).toBe(32);
    expect(COMPARE_DEFAULT_MAX_HISTORY).toBe(20);
    expect(COMPARE_DEFAULT_MAX_WARNINGS).toBe(20);
    const baseRoom = {
      id: 'room_default_bounds_s2',
      title: 'Default Bounds Room',
      ordering: 'sequential' as const,
      defaultRecipients: ['p_claude'],
      participants: [
        { id: 'p_claude', handle: 'claude', provider: 'claude' },
        { id: 'p_codex', handle: 'codex', provider: 'codex' },
      ],
    };
    const defaultWarnLines: string[] = [];
    const defaultComp = new RoomsDeliveryComparator({ log: (line) => defaultWarnLines.push(line) });
    cleanups.push(() => defaultComp.close());
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 36; i += 1) {
      const ok = defaultComp.enqueueCancelComparison({
        operation: 'cancel_delivery',
        room: baseRoom,
        floor: 'addressed',
        pausedParticipantIds: new Set(),
        watcherParticipantIds: new Set(),
        priorDeliveries: [{ id: `def-cn-${i}`, messageSeq: 1, participantId: 'p_claude', state: 'queued', createdAt: '2026-12-06T00:00:01.000Z' }],
        targetDeliveryId: `def-cn-${i}`,
        legacy: { ok: false, cancelledParticipantIds: [], errorCode: 'CONFLICT' },
      });
      if (ok) accepted += 1;
      else rejected += 1;
    }
    expect(accepted).toBe(32);
    expect(rejected).toBe(4);
    const drainStartedAt = Date.now();
    await defaultComp.drain();
    const drainElapsedMs = Date.now() - drainStartedAt;
    expect(drainElapsedMs).toBeLessThan(10_000);
    const defaultStats = defaultComp.stats();
    const defaultSummary = defaultComp.getCompareSummary();
    expect(defaultStats.comparedCount).toBe(32);
    expect(defaultStats.droppedCount).toBe(4);
    expect(defaultSummary.comparisonsRun).toBe(32);
    expect(defaultSummary.dropped).toBe(4);
    expect(defaultStats.recentDiffs).toHaveLength(20);
    expect(defaultSummary.recentDiffs).toHaveLength(20);
    expect(defaultWarnLines).toHaveLength(21); // 20 warnings + 1 cap notice
    expect(defaultStats.suppressedWarnings).toBe(12);
  }, 15_000);

  it('S2-R2 (h): injected capture failure across RoomService admit, cancel, archive, cancelQueued, and settle is fail-open (identical legacy outcome ON vs OFF), increments bounded errorCount/droppedCount (not comparedCount/matchedCount), respects maxWarnings/suppressedWarnings, and leaks zero message bodies', async () => {
    const secretBody = 'TOP_SECRET_R2_CAPTURE_FAILURE_BODY_NEVER_LEAK';

    const runScenario = async (compareEnabled: boolean) => {
      const warnLines: string[] = [];
      const comp = compareEnabled
        ? new RoomsDeliveryComparator({ log: (line) => warnLines.push(line), maxWarnings: 2 })
        : undefined;
      if (comp) cleanups.push(() => comp.close());

      const h = makeControlledRoomHarness({ floor: 'addressed', compare: comp, compareEnabled, tickMs: 25 });
      h.rtClaude.replies.push(`claude settled reply ${secretBody}`);
      h.rtCodex.replies.push(`codex settled reply ${secretBody}`);

      // Room 1: admit + settle path
      const r1 = h.rooms.create({
        idempotencyKey: randomUUID(),
        title: 'Fail-Open Admit Settle Room',
        participants: [
          { sessionId: h.sClaude.id, handle: 'claude' },
          { sessionId: h.sCodex.id, handle: 'codex' },
        ],
      });
      const s1 = h.rooms.send(r1.room.id, {
        idempotencyKey: randomUUID(),
        text: `@claude ${secretBody}`,
        recipients: ['claude'],
      });
      // Drain send/reservation comparisons first if compareEnabled, then isolate capture failures.
      if (comp) await comp.drain();
      const comparedBeforeR1 = comp?.stats().comparedCount ?? 0;
      const matchedBeforeR1 = comp?.stats().matchedCount ?? 0;

      // Corrupt defaultRecipients = null (JSON/structuredClone-safe; breaks snapshotRoomForCompare spread only!).
      const liveR1 = (h.rooms as unknown as { state: { rooms: Array<{ id: string; defaultRecipients: unknown }> } }).state.rooms.find((x) => x.id === r1.room.id)!;
      liveR1.defaultRecipients = null;

      // Also inject a capture-only throw on pre-settle snapshotSettlePriorForCompare by failing messages() ONLY while settling delivery is still 'sending' WITH an actionId (after admit's managed.send).
      const rawRooms = h.rooms as unknown as {
        messages: (id: string) => unknown[];
        state: { deliveries: Array<{ id: string; roomId: string; state: string; actionId?: string }> };
      };
      const origMessages = rawRooms.messages.bind(h.rooms);
      let preSettleCaptureThrew = false;
      rawRooms.messages = (id: string) => {
        if (
          id === r1.room.id
          && !preSettleCaptureThrew
          && rawRooms.state.deliveries.some((d) => d.id === s1.deliveries[0]!.id && d.state === 'sending' && Boolean(d.actionId))
        ) {
          preSettleCaptureThrew = true;
          throw new Error(`injected pre-settle capture boom ${secretBody}`);
        }
        return origMessages(id);
      };

      // Start scheduler: admit MUST dispatch delivery to sending -> finished (never stuck queued!), and settle MUST finish & post reply!
      h.rooms.start();
      await waitFor(
        () => rawRooms.state.deliveries.find((d) => d.id === s1.deliveries[0]!.id)?.state === 'finished',
        5_000,
      );
      rawRooms.messages = origMessages;
      if (comp) await comp.drain();
      const deltaComparedR1 = (comp?.stats().comparedCount ?? 0) - comparedBeforeR1;
      const deltaMatchedR1 = (comp?.stats().matchedCount ?? 0) - matchedBeforeR1;
      const r1Final = h.rooms.snapshot(r1.room.id);

      // Room 2: cancel + archive path with corrupted defaultRecipients
      await h.rooms.stop();
      const r2 = h.rooms.create({
        idempotencyKey: randomUUID(),
        title: 'Fail-Open Cancel Archive Room',
        participants: [
          { sessionId: h.sClaude.id, handle: 'claude' },
          { sessionId: h.sCodex.id, handle: 'codex' },
        ],
      });
      const s2 = h.rooms.send(r2.room.id, {
        idempotencyKey: randomUUID(),
        text: `@codex cancel me ${secretBody}`,
        recipients: ['codex'],
      });
      if (comp) await comp.drain();
      const comparedBeforeR2 = comp?.stats().comparedCount ?? 0;
      const matchedBeforeR2 = comp?.stats().matchedCount ?? 0;
      const liveR2 = (h.rooms as unknown as { state: { rooms: Array<{ id: string; defaultRecipients: unknown }> } }).state.rooms.find((x) => x.id === r2.room.id)!;
      liveR2.defaultRecipients = null;

      const afterCancel = await h.rooms.cancel(r2.room.id, s2.deliveries[0]!.id);
      const afterArchiveList = h.rooms.archive(r2.room.id);
      if (comp) await comp.drain();
      const deltaComparedR2 = (comp?.stats().comparedCount ?? 0) - comparedBeforeR2;
      const deltaMatchedR2 = (comp?.stats().matchedCount ?? 0) - matchedBeforeR2;

      // Team room: cancelQueued path with corrupted defaultRecipients
      const teamSnap = h.rooms.teams.create({
        idempotencyKey: randomUUID(),
        name: 'Fail-Open CancelQueued Team',
        objective: 'Verify cancelQueued fail-open on capture failure',
        projectId: 'proj_s2',
        participants: [
          { sessionId: h.sClaude.id, handle: 'claude', role: 'reviewer' },
          { sessionId: h.sCodex.id, handle: 'codex', role: 'builder' },
        ],
      });
      const teamRoomId = teamSnap.team.conversations[0]!;
      h.rooms.send(teamRoomId, {
        idempotencyKey: randomUUID(),
        text: `@claude @codex queued team ${secretBody}`,
        recipients: ['claude', 'codex'],
      });
      if (comp) await comp.drain();
      const comparedBeforeTeam = comp?.stats().comparedCount ?? 0;
      const matchedBeforeTeam = comp?.stats().matchedCount ?? 0;
      const liveTeamRoom = (h.rooms as unknown as { state: { rooms: Array<{ id: string; defaultRecipients: unknown }> } }).state.rooms.find((x) => x.id === teamRoomId)!;
      liveTeamRoom.defaultRecipients = null;

      const cancelledQueuedCount = h.rooms.cancelQueued(teamSnap.team.id);
      if (comp) await comp.drain();
      const deltaComparedTeam = (comp?.stats().comparedCount ?? 0) - comparedBeforeTeam;
      const deltaMatchedTeam = (comp?.stats().matchedCount ?? 0) - matchedBeforeTeam;

      return {
        r1DeliveryState: r1Final.deliveries[0]!.state,
        r1ReplyCount: r1Final.messages.filter((m) => m.author !== 'user').length,
        r2CancelState: afterCancel.deliveries[0]!.state,
        r2Archived: !afterArchiveList.some((x) => x.id === r2.room.id),
        cancelledQueuedCount,
        teamDeliveriesCancelled: h.rooms.snapshot(teamRoomId).deliveries.every((d) => d.state === 'cancelled'),
        preSettleCaptureThrew,
        warnLines,
        stats: comp?.stats(),
        summary: comp?.getCompareSummary(),
        deltaComparedAfterCorrupt: deltaComparedR1 + deltaComparedR2 + deltaComparedTeam,
        deltaMatchedAfterCorrupt: deltaMatchedR1 + deltaMatchedR2 + deltaMatchedTeam,
      };
    };

    const offRes = await runScenario(false);
    const onRes = await runScenario(true);

    // Legacy outcomes MUST be 100% identical with roomsCompare ON vs OFF.
    expect(offRes.r1DeliveryState).toBe('finished');
    expect(onRes.r1DeliveryState).toBe(offRes.r1DeliveryState);
    expect(onRes.r1ReplyCount).toBe(offRes.r1ReplyCount);
    expect(onRes.r2CancelState).toBe('cancelled');
    expect(onRes.r2CancelState).toBe(offRes.r2CancelState);
    expect(onRes.r2Archived).toBe(true);
    expect(onRes.r2Archived).toBe(offRes.r2Archived);
    expect(onRes.cancelledQueuedCount).toBe(2);
    expect(onRes.cancelledQueuedCount).toBe(offRes.cancelledQueuedCount);
    expect(onRes.teamDeliveriesCancelled).toBe(true);
    expect(onRes.preSettleCaptureThrew).toBe(true);

    // Lost comparisons increment errorCount & droppedCount (NEVER comparedCount or matchedCount).
    expect(onRes.stats).toBeDefined();
    expect(onRes.deltaComparedAfterCorrupt).toBe(0);
    expect(onRes.deltaMatchedAfterCorrupt).toBe(0);
    expect(onRes.stats!.errorCount).toBeGreaterThanOrEqual(5);
    expect(onRes.stats!.droppedCount).toBeGreaterThanOrEqual(5);
    expect(onRes.summary!.dropped).toBeGreaterThanOrEqual(5);
    // Respects maxWarnings=2 + 1 cap notice = 3 lines max, and tracks suppressedWarnings.
    expect(onRes.warnLines.length).toBe(3);
    expect(onRes.stats!.suppressedWarnings).toBe(onRes.stats!.errorCount - 2);
    // Zero message body leaks in warnings or summary.
    expect(onRes.warnLines.join('\n')).not.toContain(secretBody);
    expect(JSON.stringify(onRes.summary)).not.toContain(secretBody);
  }, 30_000);

  it('S2-R2 (i): missing-message admission (!message during admit) marks legacy delivery failed AND enqueues and executes an admission comparison for gateOutcome="failed" (messageMissing: true, matched: true)', async () => {
    const entries: RoomDeliveryComparisonEntry[] = [];
    const comp = new RoomsDeliveryComparator({ onComparison: (e) => entries.push(e) });
    cleanups.push(() => comp.close());

    const h = makeControlledRoomHarness({ floor: 'addressed', compare: comp, tickMs: 25 });
    const room = h.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Missing Message Admit Room',
      participants: [
        { sessionId: h.sClaude.id, handle: 'claude' },
        { sessionId: h.sCodex.id, handle: 'codex' },
      ],
    });
    const sent = h.rooms.send(room.room.id, {
      idempotencyKey: randomUUID(),
      text: '@claude message that vanishes before admit',
    });
    expect(sent.deliveries).toHaveLength(1);
    const deliveryId = sent.deliveries[0]!.id;

    // Remove the room message before admit() runs so legacy hits the !message branch.
    const rawState = (h.rooms as unknown as {
      state: {
        messages: Array<{ roomId: string; seq: number }>;
        deliveries: Array<{ id: string; roomId: string; state: string; error?: string }>;
      };
    }).state;
    rawState.messages = rawState.messages.filter((m) => !(m.roomId === room.room.id && m.seq === sent.deliveries[0]!.messageSeq));

    h.rooms.start();
    await waitFor(
      () => rawState.deliveries.find((d) => d.id === deliveryId)?.state === 'failed',
      5_000,
    );
    await comp.drain();

    const failedDelivery = rawState.deliveries.find((d) => d.id === deliveryId)!;
    expect(failedDelivery.state).toBe('failed');
    expect(failedDelivery.error).toBe('The room message is no longer available.');

    const failedGateEntries = entries.filter(
      (e) => e.kind === 'admission' && e.roomId === room.room.id && e.legacy.ok === false,
    );
    expect(failedGateEntries.length).toBeGreaterThanOrEqual(1);
    expect(failedGateEntries[0]!.matched).toBe(true);
    expect(failedGateEntries[0]!.engine.ok).toBe(false);
    expect(failedGateEntries[0]!.legacy.recipients).toEqual([]);
    expect(failedGateEntries[0]!.engine.recipients).toEqual([]);
    expect(comp.getCompareSummary().diffsFound).toBe(0);
  }, 20_000);
});
