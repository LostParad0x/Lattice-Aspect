import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { startServer } from '../start.js';
import { createContext, type AppContext } from '../app.js';
import { readLatticeSchemaMarker } from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import { LatticePersistenceOwner, type RoomsShadowDriftSummary } from '../db/persistence-owner.js';
import { RoomService } from './rooms.js';
import {
  isRoomsCompareEnabled,
  isRoomsSqliteEnabled,
  JsonRoomStorage,
  NATIVE_ROOMS_COMPARE_SWITCH,
  NATIVE_ROOMS_SQLITE_SWITCH,
  SqliteRoomStorage,
} from './rooms-storage.js';
import { ROOMS_COMPARE_KINDS, RoomsDeliveryComparator, type RoomDeliveryComparisonEntry } from './rooms-compare.js';
import { importLegacyRoomsState } from './rooms-sqlite.js';
import { buildRoomShadowSnapshot } from './rooms-shadow-adapter.js';
import { parseRecipients } from '../../shared/rooms.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix = 'lattice-t5-rooms-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(fn: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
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

function makeHarness(opts: { storageBackend?: 'json' | 'sqlite'; compare?: RoomsDeliveryComparator; compareEnabled?: boolean } = {}) {
  const root = makeTmpDir('lattice-t5-harness-');
  const dataDir = path.join(root, 'data');
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const config = loadConfig({ dataDir, port: 49123, roots: [projectDir] });
  const ctx: AppContext = createContext(config, { seedReal: false, discoverVault: false });
  ctx.store.state.projects.push({ id: 'proj_t5', name: 'Track 5 Project', rootPath: projectDir, archived: false } as any);

  const managed = ctx.agents.managed!;
  const cs = managed.create({ provider: 'claude', projectId: 'proj_t5', cwd: projectDir, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const xs = managed.create({ provider: 'codex', projectId: 'proj_t5', cwd: projectDir, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });

  const roomsDir = path.join(root, 'rooms-store');
  const rooms = new RoomService({
    dataDir: roomsDir,
    managed,
    drafts: ctx.drafts,
    files: ctx.files,
    notes: ctx.notes,
    projects: () => ctx.store.state.projects,
    floor: 'open',
    storageBackend: opts.storageBackend ?? 'json',
    ...(opts.compare ? { compare: opts.compare } : {}),
    ...(opts.compareEnabled !== undefined ? { compareEnabled: opts.compareEnabled } : {}),
  });

  cleanups.push(async () => {
    await rooms.stop();
    await ctx.rooms.stop();
    ctx.orchestration.stop();
    await ctx.tokenSessions?.stop();
  });

  return { root, dataDir, roomsDir, projectDir, ctx, managed, cs, xs, rooms };
}

afterEach(async () => {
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

describe('Track 5 WP-3 rooms reversible steps', () => {
  it('defaults LATTICE_NATIVE_ROOMS_SQLITE to false in v1 and v2, and LATTICE_NATIVE_ROOMS_COMPARE to false in v1 and true in v2 (reversible via off)', () => {
    expect(isRoomsSqliteEnabled({})).toBe(false);
    expect(isRoomsSqliteEnabled({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
    expect(isRoomsSqliteEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(false);
    expect(isRoomsSqliteEnabled({ [NATIVE_ROOMS_SQLITE_SWITCH]: 'off' })).toBe(false);
    expect(isRoomsSqliteEnabled({ [NATIVE_ROOMS_SQLITE_SWITCH]: 'on' })).toBe(true);
    expect(isRoomsSqliteEnabled({ [NATIVE_ROOMS_SQLITE_SWITCH]: 'true' })).toBe(true);

    expect(isRoomsCompareEnabled({})).toBe(false);
    expect(isRoomsCompareEnabled({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
    expect(isRoomsCompareEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
    expect(isRoomsCompareEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', [NATIVE_ROOMS_COMPARE_SWITCH]: 'off' })).toBe(false);
    expect(isRoomsCompareEnabled({ [NATIVE_ROOMS_COMPARE_SWITCH]: 'false' })).toBe(false);
    expect(isRoomsCompareEnabled({ [NATIVE_ROOMS_COMPARE_SWITCH]: 'on' })).toBe(true);
    expect(isRoomsCompareEnabled({ [NATIVE_ROOMS_COMPARE_SWITCH]: '1' })).toBe(true);
  });

  it('takes a pre-first-copy backup, performs incremental shadow copies, and deletes SQLite rows for deleted rooms and messages', async () => {
    const h = makeHarness({ storageBackend: 'json' });
    const owner = await LatticePersistenceOwner.open(h.roomsDir);
    cleanups.push(() => owner.close());

    const r1 = h.rooms.create({ idempotencyKey: randomUUID(), title: 'Room One', claudeSessionId: h.cs.id, codexSessionId: h.xs.id });
    const r2 = h.rooms.create({ idempotencyKey: randomUUID(), title: 'Room Two', claudeSessionId: h.cs.id, codexSessionId: h.xs.id });
    h.rooms.send(r1.room.id, { idempotencyKey: randomUUID(), text: 'hello room one', quiet: true });
    h.rooms.send(r2.room.id, { idempotencyKey: randomUUID(), text: 'hello room two', quiet: true });

    // rooms.json exists on disk before first copy.
    const roomsJsonPath = path.join(h.roomsDir, 'rooms', 'rooms.json');
    expect(fs.existsSync(roomsJsonPath)).toBe(true);
    const roomsJsonBefore = fs.readFileSync(roomsJsonPath, 'utf8');

    // First copy-on-save creates a pre-first-copy backup of rooms.json (and lattice.sqlite).
    const first = owner.mirrorRooms(buildRoomShadowSnapshot(h.rooms.shadowSnapshot()));
    expect(first).toEqual({ mirrored: true });
    const backupPath = path.join(h.roomsDir, 'rooms', 'rooms.json.pre-shadow-copy.bak');
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(fs.readFileSync(backupPath, 'utf8')).toBe(roomsJsonBefore);
    expect(owner.firstCopyBackupPath).toBe(backupPath);
    expect(owner.compareRooms(h.rooms.shadowSnapshot()).equivalent).toBe(true);

    // Incremental update: append 1 message to Room One -> Room Two is skipped unchanged!
    h.rooms.send(r1.room.id, { idempotencyKey: randomUUID(), text: 'second message in room one', quiet: true });
    const incSummary = importLegacyRoomsState(owner.db, h.rooms.shadowSnapshot(), { incremental: true });
    expect(incSummary.status).toBe('completed');
    expect(incSummary.importedRooms).toBe(1);
    expect(incSummary.skippedUnchangedRooms).toBe(1);
    expect(incSummary.importedMessages).toBe(1);
    expect(owner.compareRooms(h.rooms.shadowSnapshot()).equivalent).toBe(true);

    // Delete Room Two and remove message seq 1 from Room One -> SQLite deletes those rows cleanly.
    const snap = h.rooms.shadowSnapshot();
    const afterDelete = {
      ...snap,
      rooms: snap.rooms.filter((r) => r.id === r1.room.id),
      messages: snap.messages.filter((m) => m.roomId === r1.room.id && m.seq !== 1),
      deliveries: snap.deliveries.filter((d) => d.roomId === r1.room.id),
      nextSeq: { [r1.room.id]: snap.nextSeq[r1.room.id]! },
    };
    const delRes = owner.mirrorRooms(buildRoomShadowSnapshot(afterDelete));
    expect(delRes).toEqual({ mirrored: true });
    expect(owner.roomsShadow.status().lastDeletedRooms).toBe(1);
    expect(owner.roomsShadow.status().lastDeletedMessages).toBe(2);
    expect(owner.compareRooms(afterDelete).equivalent).toBe(true);
    expect(readLatticeSchemaMarker(h.roomsDir)?.ignoredByOlder).toBe(true);
  });

  it('wires startup and periodic drift comparison in startServer, exposes sanitized drift callbacks, and stops cleanly without leaking timers', async () => {
    const root = makeTmpDir('lattice-t5-server-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const port = await freePort();
    const config = loadConfig({ dataDir, port });

    let capturedCtx: AppContext | undefined;
    const driftEvents: RoomsShadowDriftSummary[] = [];

    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true },
      roomsCompareIntervalMs: 40,
      contextFactory: (cfg, opts) => {
        const ctx = createContext(cfg, opts);
        capturedCtx = ctx;
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const persistence = capturedCtx!.nativeHosts!.persistence!;
    expect(persistence).toBeDefined();
    expect(persistence.isOpen).toBe(true);
    expect(persistence.isRoomsComparisonScheduled).toBe(true);

    // Startup comparison already ran immediately on boot.
    const initial = persistence.getRoomsDriftSummary();
    expect(initial.checked).toBe(true);
    expect(initial.equivalent).toBe(true);
    expect(initial.checkCount).toBeGreaterThanOrEqual(1);
    expect(initial.driftCount).toBe(0);

    // Subscribe to System drift callback and wait for periodic tick.
    const unsub = persistence.onRoomsDriftSummary((s) => driftEvents.push(s));
    await waitFor(() => driftEvents.length >= 1, 'periodic drift check callback');
    expect(persistence.getRoomsDriftSummary().checkCount).toBeGreaterThanOrEqual(2);

    // Inject synthetic drift directly into SQLite (extra shadow conversation) and verify periodic check catches it.
    const nowIso = new Date().toISOString();
    persistence.db.transaction((raw) => {
      raw
        .prepare(
          `INSERT INTO conversations (id, kind, title, participant_agent_ids_json, open_floor, revision, stopped_through_seq, last_seq, created_at, updated_at)
           VALUES ('conv_drift_probe', 'room', 'Drift Probe', '[]', 1, 1, 0, 0, ?, ?)`,
        )
        .run(nowIso, nowIso);
      raw
        .prepare(
          `INSERT INTO room_shadow_meta (conversation_id, legacy_room_id, floor, ordering, archived, max_agent_hops, max_fanout_per_turn, updated_at)
           VALUES ('conv_drift_probe', 'room_drift_probe', 'open', 'concurrent', 0, 6, 12, ?)`,
        )
        .run(nowIso);
    });

    await waitFor(() => driftEvents.some((e) => !e.equivalent && e.extraRooms === 1), 'drift detected on periodic schedule');
    const latest = persistence.getRoomsDriftSummary();
    expect(latest.equivalent).toBe(false);
    expect(latest.extraRooms).toBe(1);
    expect(latest.driftCount).toBeGreaterThanOrEqual(1);

    unsub();
    await service.stop();

    // Shutdown cleanly clears the periodic comparison timer so zero timers leak.
    expect(persistence.isRoomsComparisonScheduled).toBe(false);
    expect(persistence.isOpen).toBe(false);
  });

  it('runs RoomService behind one RoomStorage interface on both JSON (default) and SQLite (opt-in) with full restart persistence', async () => {
    // 1. Default JSON implementation
    const hJson = makeHarness({ storageBackend: 'json' });
    expect(hJson.rooms.storageBackend).toBe('json');
    const jsonRoom = hJson.rooms.create({ idempotencyKey: randomUUID(), title: 'JSON Room', claudeSessionId: hJson.cs.id, codexSessionId: hJson.xs.id });
    hJson.rooms.send(jsonRoom.room.id, { idempotencyKey: randomUUID(), text: 'persisted to json', quiet: true });
    expect(fs.existsSync(path.join(hJson.roomsDir, 'rooms', 'rooms.json'))).toBe(true);

    // 2. Opt-in SQLite implementation (writes only a schemaVersion > 2 cutover sentinel to rooms.json; reads/writes SQLite relational tables!)
    const hSql = makeHarness({ storageBackend: 'sqlite' });
    expect(hSql.rooms.storageBackend).toBe('sqlite');
    const sqlRoom = hSql.rooms.create({ idempotencyKey: randomUUID(), title: 'SQLite Room', claudeSessionId: hSql.cs.id, codexSessionId: hSql.xs.id });
    hSql.rooms.send(sqlRoom.room.id, { idempotencyKey: randomUUID(), text: 'persisted to sqlite', quiet: true });
    const sqlSentinelPath = path.join(hSql.roomsDir, 'rooms', 'rooms.json');
    expect(fs.existsSync(sqlSentinelPath)).toBe(true);
    const sqlSentinelRaw = fs.readFileSync(sqlSentinelPath, 'utf8');
    expect(sqlSentinelRaw).not.toContain('persisted to sqlite');
    expect(JSON.parse(sqlSentinelRaw)).toMatchObject({ schemaVersion: 3, sqliteAuthoritative: true });

    // Verify relational rows actually exist in lattice.sqlite.
    const verifyDb = LatticeDb.open(hSql.roomsDir, { readOnly: true });
    try {
      const convCount = (verifyDb.rawDb.prepare('SELECT COUNT(*) AS n FROM conversations').get() as { n: number }).n;
      const msgRow = verifyDb.rawDb.prepare('SELECT body FROM messages WHERE seq = 1').get() as { body: string } | undefined;
      expect(convCount).toBe(1);
      expect(msgRow?.body).toBe('persisted to sqlite');
    } finally {
      verifyDb.close();
    }

    // Stop and reopen a brand-new RoomService on SQLite -> exact state reloads from SQLite.
    await hSql.rooms.stop();
    const reopened = new RoomService({
      dataDir: hSql.roomsDir,
      managed: hSql.managed,
      drafts: hSql.ctx.drafts,
      files: hSql.ctx.files,
      notes: hSql.ctx.notes,
      projects: () => hSql.ctx.store.state.projects,
      floor: 'open',
      storageBackend: 'sqlite',
    });
    cleanups.push(() => reopened.stop());
    expect(reopened.storageBackend).toBe('sqlite');
    const snap = reopened.snapshot(sqlRoom.room.id);
    expect(snap.room.title).toBe('SQLite Room');
    expect(snap.messages.map((m) => m.text)).toEqual(['persisted to sqlite']);

    // 3. Direct interface parity check: JsonRoomStorage & SqliteRoomStorage both satisfy RoomStorage.
    const jsonStore = new JsonRoomStorage(makeTmpDir('lattice-json-store-'));
    const sqliteStore = new SqliteRoomStorage({ dataDir: makeTmpDir('lattice-sqlite-store-') });
    expect(jsonStore.backend).toBe('json');
    expect(sqliteStore.backend).toBe('sqlite');
    expect(jsonStore.load().state.rooms).toEqual([]);
    expect(sqliteStore.load().state.rooms).toEqual([]);
  });

  it('runs observe-only compare mode behind LATTICE_NATIVE_ROOMS_COMPARE: logs diffs while old code always decides and live mention matcher is unchanged', async () => {
    // 1. Default compare mode is OFF -> comparator absent.
    const hOff = makeHarness({ storageBackend: 'json', compareEnabled: false });
    expect(hOff.rooms.compareStats()).toBeUndefined();

    // 2. Compare mode ON: runs GroupCollaborationEngine beside legacy RoomService.send & settle/fanOut.
    const loggedLines: string[] = [];
    const entries: RoomDeliveryComparisonEntry[] = [];
    const comparator = new RoomsDeliveryComparator({
      log: (line) => loggedLines.push(line),
      onComparison: (entry) => entries.push(entry),
    });
    cleanups.push(() => comparator.close());

    const hOn = makeHarness({ storageBackend: 'json', compare: comparator });
    const created = hOn.rooms.create({ idempotencyKey: randomUUID(), title: 'Compare Room', claudeSessionId: hOn.cs.id, codexSessionId: hOn.xs.id });

    // Matched addressed send (@codex)
    const snap1 = hOn.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: '@codex check this' });
    expect(snap1.deliveries.map((d) => d.participantId)).toEqual(['codex']);

    // Matched open-floor unaddressed send -> goes to both participants with choice: true
    const snap2 = hOn.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'open floor question' });
    const msg2Delivs = snap2.deliveries.filter((d) => d.messageSeq === 2);
    expect(msg2Delivs.map((d) => d.participantId)).toEqual(['claude', 'codex']);
    expect(msg2Delivs.every((d) => d.choice)).toBe(true);

    // Unknown leading handle: legacy refuses AND comparator observes matching refusal
    expect(() => hOn.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: '@nobody hello' })).toThrow(/No participant here/);

    // Live mention matcher is UNCHANGED (mid-sentence @codex still does not trigger addressed mention)
    const direct = parseRecipients('please ask @codex later', [{ id: 'claude', handle: 'claude' }, { id: 'codex', handle: 'codex' }], ['claude'], ['aura']);
    expect(direct.addressed).toBe(false);
    expect(direct.recipients).toEqual(['claude']);

    await comparator.drain();
    expect(ROOMS_COMPARE_KINDS).toEqual(['send', 'fanOut', 'admission', 'reservation', 'stop', 'cancel']);
    expect(entries.filter((e) => e.kind === 'send')).toHaveLength(3);
    expect(entries.filter((e) => e.kind === 'reservation')).toHaveLength(2);
    expect(entries.every((e) => e.matched)).toBe(true);
    expect(loggedLines).toHaveLength(0);

    // 3. Deliberate divergence between legacy fanOut and GroupCollaborationEngine (hop depth > maxAgentHops = 6):
    //    GroupCollaborationEngine blocks via hop_limit_exceeded while legacy RoomService still fans out.
    //    Comparator MUST log the diff cleanly and NEVER alter legacy's decision.
    const diffEntry = comparator.compareSettleDecision({
      room: hOn.rooms.snapshot(created.room.id).room,
      floor: 'open',
      pausedParticipantIds: new Set(),
      watcherParticipantIds: new Set(),
      priorMessages: [
        { roomId: created.room.id, seq: 1, author: 'user', text: 'start', at: new Date().toISOString(), recipients: ['claude', 'codex'] },
      ],
      priorDeliveries: [],
      settlingDelivery: {
        id: 'deliv_deep_hop',
        roomId: created.room.id,
        messageSeq: 1,
        participantId: 'claude',
        sessionId: hOn.cs.id,
        key: `room:${created.room.id}:deliv_deep_hop`,
        state: 'sending',
        peer: true,
        choice: true,
        depth: 6,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      outcome: 'finished',
      replyText: 'hop 6 substantive reply',
      complete: true,
      legacy: {
        passed: false,
        postedReply: true,
        fanOutRecipients: ['codex'],
      },
    });
    expect(diffEntry).toBeDefined();
    expect(diffEntry!.matched).toBe(false);
    expect(diffEntry!.legacy.recipients).toEqual(['codex']);
    expect(diffEntry!.engine.recipients).toEqual([]);
    expect(diffEntry!.engine.diagnostics).toContain('hop_limit_exceeded');
    expect(loggedLines).toHaveLength(1);
    expect(loggedLines[0]).toContain('[rooms-compare] diff (fanOut)');
    expect(loggedLines[0]).toContain('hop_limit_exceeded');
    expect(hOn.rooms.compareStats()!.diffCount).toBe(1);
  });
});
