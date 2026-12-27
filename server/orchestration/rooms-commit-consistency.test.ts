import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import { LatticeDb } from '../db/lattice-db.js';
import {
  doRoomsCutoverMarkersMatch,
  exportSqliteRoomsToJson,
  JsonRoomStorage,
  META_ROOMS_SQLITE_AUTHORITY_JSON,
  SqliteRoomStorage,
  verifyFullRoomsParity,
  type RoomsSqliteAuthorityMarker,
} from './rooms-storage.js';
import { ROOM_LIMITS, type RoomMessageEvent } from './rooms.js';

const tempDirs: string[] = [];
const activeStops: Array<() => Promise<void> | void> = [];

function makeFixture(opts: {
  readonly roomsSqlite?: boolean;
  readonly agentsSqlite?: boolean;
  readonly shadowDb?: boolean;
  readonly dataDir?: string;
  readonly projDir?: string;
} = {}) {
  const root = opts.dataDir ? path.dirname(opts.dataDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'la01-rooms-'));
  if (!opts.dataDir) tempDirs.push(root);
  const dataDir = opts.dataDir ?? path.join(root, 'data');
  const projDir = opts.projDir ?? path.join(root, 'project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  const cfg = loadConfig({ dataDir, port: 49471, roots: [projDir] });
  const ctx: AppContext = createContext(cfg, {
    seedReal: false,
    discoverVault: false,
    activityBackground: false,
    nativeHostFlags: {
      shadowDb: opts.shadowDb ?? true,
      roomsSqlite: opts.roomsSqlite ?? true,
      agentsSqlite: opts.agentsSqlite ?? true,
    },
  });
  if (!ctx.store.state.projects.some((p) => p.id === 'synthetic')) {
    ctx.store.state.projects.push({
      id: 'synthetic',
      name: 'Fixture',
      kind: 'code',
      description: '',
      rootPath: projDir,
      tags: [],
      archived: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }
  const managed = ctx.agents.managed!;
  const createSession = (provider: 'claude' | 'codex') =>
    managed.create({
      provider,
      projectId: 'synthetic',
      idempotencyKey: randomUUID(),
      config: { model: 'fixture', policy: 'review', trustRuntime: true } as any,
    });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await ctx.rooms.stop();
    ctx.orchestration.stop();
    await ctx.tokenSessions?.stop();
    await ctx.nativeHosts?.stop();
  };
  activeStops.push(stop);
  return { root, dataDir, projDir, ctx, managed, createSession, stop };
}

function readDbAuthorityMarker(db: LatticeDb): RoomsSqliteAuthorityMarker | undefined {
  const row = db.rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(META_ROOMS_SQLITE_AUTHORITY_JSON) as { value?: string } | undefined;
  return row?.value ? (JSON.parse(row.value) as RoomsSqliteAuthorityMarker) : undefined;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeStops.length) {
    const fn = activeStops.pop()!;
    try { await fn(); } catch { /* ignore */ }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('LA-01: Room message commit consistency in steady-state SQLite mode', () => {
  it('persists a return to earlier room content even when that exact receipt already exists', async () => {
    const { ctx, dataDir, createSession, stop } = makeFixture();
    const { room } = ctx.rooms.create({
      idempotencyKey: randomUUID(), title: 'Receipt replay',
      claudeSessionId: createSession('claude').id, codexSessionId: createSession('codex').id,
    });
    ctx.rooms.send(room.id, { idempotencyKey: randomUUID(), text: 'kept across revisions', quiet: true });
    await stop();
    const db = LatticeDb.open(dataDir);
    try {
      const storage = new SqliteRoomStorage({ dataDir, db });
      const state = storage.load().state;
      const saved = structuredClone(state);
      storage.save(state);
      state.rooms[0]!.title = 'Intermediate state';
      storage.save(state);
      expect(storage.load().state.rooms[0]?.title).toBe('Intermediate state');
      storage.save(saved);
      expect(storage.load().state.rooms[0]?.title).toBe(room.title);
    } finally { db.close(); }
    const reopened = new SqliteRoomStorage({ dataDir }).load();
    expect(reopened.unavailable).toBeUndefined();
    expect(reopened.state.rooms[0]?.title).toBe(room.title);
    expect(reopened.state.messages.map(m => m.text)).toEqual(['kept across revisions']);
  });

  it('restores pruned history on an aborted append and commits exactly one replacement on retry', async () => {
    const initial = makeFixture(), { dataDir, projDir } = initial;
    const { room } = initial.ctx.rooms.create({
      idempotencyKey: randomUUID(), title: 'Bounded history',
      claudeSessionId: initial.createSession('claude').id, codexSessionId: initial.createSession('codex').id,
    });
    await initial.stop();
    const storage = new SqliteRoomStorage({ dataDir });
    const seed = storage.load().state, limit = ROOM_LIMITS.messagesPerRoom;
    const at = new Date().toISOString(), participant = room.participants[0]!;
    for (let seq = 1; seq <= limit; seq++) seed.messages.push({ roomId: room.id, seq, text: 'saved ' + seq, author: 'user', at });
    seed.nextSeq[room.id] = limit + 1;
    seed.deliveries.push({ id: randomUUID(), key: randomUUID(), roomId: room.id, messageSeq: 1, participantId: participant.id,
      sessionId: participant.sessionId, state: 'finished', createdAt: at, updatedAt: at });
    storage.save(seed);

    const { ctx, stop } = makeFixture({ dataDir, projDir });
    await ctx.rooms.stop();
    const db = LatticeDb.open(dataDir);
    ctx.rooms.attachSharedSqlite(() => db);
    try {
      const before = ctx.rooms.messageEventHead();
      const input = { idempotencyKey: randomUUID(), text: 'replacement', recipients: [participant.id] };
      db.rawDb.exec("CREATE TRIGGER abort_receipt BEFORE INSERT ON import_receipts BEGIN SELECT RAISE(ABORT, 'receipt refused'); END;");
      expect(() => ctx.rooms.send(room.id, input)).toThrow(/receipt refused/);
      db.rawDb.exec('DROP TRIGGER abort_receipt');
      expect(ctx.rooms.messageAt(room.id, 1)?.text).toBe('saved 1');
      expect(ctx.rooms.messageAt(room.id, limit + 1)).toBeUndefined();
      expect(ctx.rooms.messageEventHead()).toEqual(before);
      // Inspect the transaction through its existing writer. A second writer cannot open this file.
      const readBack = () => {
        const loaded = new SqliteRoomStorage({ dataDir, db }).load();
        expect(loaded.unavailable).toBeUndefined();
        return loaded.state;
      };
      const afterFailure = readBack();
      expect(afterFailure.messages).toHaveLength(limit);
      expect(afterFailure.deliveries.map(d => d.id)).toEqual([seed.deliveries[0]!.id]);
      expect(db.rawDb.prepare('SELECT count(*) AS n FROM turn_reservations').get()?.n).toBe(1);
      ctx.rooms.send(room.id, input);
      ctx.rooms.send(room.id, input);
      expect(ctx.rooms.messageEventHead()).toMatchObject({ head: before.head + 1, gap: false });
      expect(ctx.rooms.messageAt(room.id, 1)).toBeUndefined();
      expect(ctx.rooms.messageAt(room.id, limit + 1)?.text).toBe('replacement');
      const result = readBack();
      expect(result.messages).toHaveLength(limit);
      expect(result.messages.some(m => m.seq === 1)).toBe(false);
      expect(result.deliveries.map(d => d.messageSeq)).toEqual([limit + 1]);
      expect(db.rawDb.prepare('SELECT trigger_seq FROM turn_reservations').all()).toEqual([{ trigger_seq: limit + 1 }]);
    } finally { await stop(); db.close(); }
    const reopened = new SqliteRoomStorage({ dataDir }).load();
    expect(reopened.unavailable).toBeUndefined();
    expect(reopened.state.messages).toHaveLength(limit);
    expect(reopened.state.messages.find(m => m.seq === limit + 1)?.text).toBe('replacement');
    expect(reopened.state.deliveries.map(d => d.messageSeq)).toEqual([limit + 1]);
  }, 30_000);

  it('aborts cleanly before commit on SQLite error (shared DB): memory=0, db=0, 0 events, same-key retry succeeds cleanly', async () => {
    const { ctx, dataDir, createSession, stop } = makeFixture();
    const claude = createSession('claude');
    const codex = createSession('codex');
    const { room } = ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Pre-commit abort room',
      claudeSessionId: claude.id,
      codexSessionId: codex.id,
    });

    // Establish an earlier acknowledged message first to verify it is preserved.
    const priorKey = randomUUID();
    ctx.rooms.send(room.id, { idempotencyKey: priorKey, text: 'earlier acknowledged', quiet: true });
    const receivedEvents: Array<RoomMessageEvent | null> = [];
    const unsub = ctx.rooms.onMessageEvent((ev) => receivedEvents.push(ev));
    const headBefore = ctx.rooms.messageEventHead().head;

    const db = LatticeDb.open(dataDir);
    ctx.rooms.attachSharedSqlite(() => db);
    try {
      db.rawDb.exec("CREATE TRIGGER la01_abort BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'synthetic pre-commit abort'); END;");
      const key = randomUUID();
      expect(() => ctx.rooms.send(room.id, { idempotencyKey: key, text: 'should abort', quiet: true })).toThrow(/synthetic pre-commit abort/);
      db.rawDb.exec('DROP TRIGGER la01_abort');

      await Promise.resolve();
      const memMsgs = ctx.rooms.snapshot(room.id).messages;
      const sqlMsgs = new SqliteRoomStorage({ dataDir, db }).load().state.messages.filter((m) => m.roomId === room.id);
      expect(memMsgs.map((m) => m.text)).toEqual(['earlier acknowledged']);
      expect(sqlMsgs.map((m) => m.text)).toEqual(['earlier acknowledged']);
      expect(ctx.rooms.messageEventHead().head).toBe(headBefore);
      expect(receivedEvents).toHaveLength(0);

      // Same-key retry succeeds once trigger is gone.
      ctx.rooms.send(room.id, { idempotencyKey: key, text: 'should abort', quiet: true });
      await Promise.resolve();
      const afterMem = ctx.rooms.snapshot(room.id).messages;
      const afterSql = new SqliteRoomStorage({ dataDir, db }).load().state.messages.filter((m) => m.roomId === room.id);
      expect(afterMem.map((m) => [m.seq, m.text])).toEqual([[1, 'earlier acknowledged'], [2, 'should abort']]);
      expect(afterSql.map((m) => [m.seq, m.text])).toEqual([[1, 'earlier acknowledged'], [2, 'should abort']]);
      expect(receivedEvents.filter((e) => e && e.conversationId === room.id && e.messageSeq === 2)).toHaveLength(1);
    } finally {
      unsub();
      ctx.rooms.attachSharedSqlite(undefined);
      db.close();
      await stop();
    }
  });

  it('keeps steady-state SQLite sends single-transaction with 0 marker file rewrites across 50 sends even when marker rename throws EIO (shared & standalone handles)', async () => {
    for (const mode of ['shared', 'standalone'] as const) {
      const { ctx, dataDir, createSession, stop } = makeFixture();
      const claude = createSession('claude');
      const codex = createSession('codex');
      const { room } = ctx.rooms.create({
        idempotencyKey: randomUUID(),
        title: `Steady-state ${mode}`,
        claudeSessionId: claude.id,
        codexSessionId: codex.id,
      });

      const markerPath = path.join(dataDir, 'rooms', 'sqlite-authority.json');
      expect(fs.existsSync(markerPath)).toBe(true);
      const markerBefore = fs.readFileSync(markerPath, 'utf8');
      const markerMtimeBefore = fs.statSync(markerPath).mtimeMs;

      // Seed earlier acknowledged message.
      ctx.rooms.send(room.id, { idempotencyKey: randomUUID(), text: 'msg-0', quiet: true });

      const sharedDb = mode === 'shared' ? LatticeDb.open(dataDir) : undefined;
      if (sharedDb) ctx.rooms.attachSharedSqlite(() => sharedDb);

      let markerRenameAttempts = 0;
      const origRename = fs.renameSync;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
        if (String(dst) === markerPath) {
          markerRenameAttempts += 1;
          throw Object.assign(new Error('synthetic EIO on rooms/sqlite-authority.json'), { code: 'EIO' });
        }
        return origRename(src, dst);
      });

      const events: Array<RoomMessageEvent | null> = [];
      const unsub = ctx.rooms.onMessageEvent((e) => events.push(e));
      try {
        // 50 steady-state sends must all succeed with 0 rewrites of sqlite-authority.json.
        const keys: string[] = [];
        for (let i = 1; i <= 50; i += 1) {
          const k = randomUUID();
          keys.push(k);
          ctx.rooms.send(room.id, { idempotencyKey: k, text: `msg-${i}`, quiet: true });
        }
        // Same-key retry must be idempotent and add no duplicate.
        ctx.rooms.send(room.id, { idempotencyKey: keys[0]!, text: 'msg-1', quiet: true });
        // Subsequent distinct message gets next sequential seq (52).
        ctx.rooms.send(room.id, { idempotencyKey: randomUUID(), text: 'msg-51', quiet: true });

        await Promise.resolve();
        expect(markerRenameAttempts).toBe(0);
        expect(fs.readFileSync(markerPath, 'utf8')).toBe(markerBefore);
        expect(fs.statSync(markerPath).mtimeMs).toBe(markerMtimeBefore);

        const memMsgs = ctx.rooms.snapshot(room.id).messages;
        expect(memMsgs).toHaveLength(52);
        expect(memMsgs[0]!.seq).toBe(1);
        expect(memMsgs[0]!.text).toBe('msg-0');
        expect(memMsgs[51]!.seq).toBe(52);
        expect(memMsgs[51]!.text).toBe('msg-51');

        const verifyDb = sharedDb ?? LatticeDb.open(dataDir, { readOnly: true });
        try {
          const sqlState = new SqliteRoomStorage({ dataDir, db: verifyDb }).load().state;
          const sqlMsgs = sqlState.messages.filter((m) => m.roomId === room.id);
          expect(sqlMsgs.map((m) => [m.seq, m.text])).toEqual(memMsgs.map((m) => [m.seq, m.text]));

          // DB metadata records updated lastSqliteCommitAt while immutable cutover identity matches file marker.
          const dbMarker = readDbAuthorityMarker(verifyDb);
          const fileMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as RoomsSqliteAuthorityMarker;
          expect(dbMarker?.lastSqliteCommitAt).toBeTruthy();
          expect(doRoomsCutoverMarkersMatch(dbMarker, fileMarker)).toBe(true);
        } finally {
          if (!sharedDb) verifyDb.close();
        }

        // Event stream received each committed message once with stable messageSeq.
        const roomEvents = events.filter((e): e is RoomMessageEvent => Boolean(e && e.conversationId === room.id));
        expect(roomEvents).toHaveLength(51);
        expect(roomEvents[0]!.messageSeq).toBe(2);
        expect(roomEvents[50]!.messageSeq).toBe(52);
      } finally {
        unsub();
        renameSpy.mockRestore();
        if (sharedDb) {
          ctx.rooms.attachSharedSqlite(undefined);
          sharedDb.close();
        }
        await stop();
      }
    }
  });

  it('never reverts already-persisted memory on a post-commit secondary fault in RoomService.commit()', async () => {
    const { ctx, dataDir, createSession, stop } = makeFixture();
    const claude = createSession('claude');
    const codex = createSession('codex');
    const { room } = ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Post-commit fault room',
      claudeSessionId: claude.id,
      codexSessionId: codex.id,
    });
    // Activate the message event feed before sending so all 3 messages are recorded for replay.
    ctx.rooms.messageEventHead();
    ctx.rooms.send(room.id, { idempotencyKey: randomUUID(), text: 'earlier ok', quiet: true });

    // Inject a secondary post-commit fault AFTER storage.save() succeeds (when validEventFeed() runs inside save()).
    const roomsAny = ctx.rooms as unknown as { validEventFeed: () => unknown };
    const origValidEventFeed = roomsAny.validEventFeed.bind(ctx.rooms);
    let calls = 0;
    const spy = vi.spyOn(roomsAny, 'validEventFeed').mockImplementation(() => {
      calls += 1;
      // 1st call is inside append() before storage.save(); 2nd call is inside save() AFTER storage.save() succeeded.
      if (calls === 2) {
        throw new Error('synthetic post-commit observer failure');
      }
      return origValidEventFeed();
    });

    const disputedKey = randomUUID();
    try {
      expect(() =>
        ctx.rooms.send(room.id, { idempotencyKey: disputedKey, text: 'committed before fault', quiet: true }),
      ).toThrow(/synthetic post-commit observer failure/);
    } finally {
      spy.mockRestore();
    }

    // Memory MUST retain the committed message and updated seq (matching SQLite!).
    const memMsgs = ctx.rooms.snapshot(room.id).messages;
    expect(memMsgs.map((m) => [m.seq, m.text])).toEqual([
      [1, 'earlier ok'],
      [2, 'committed before fault'],
    ]);

    // Same-key retry must recognize the already-committed message and NOT duplicate it or collide seq.
    const retrySnap = ctx.rooms.send(room.id, { idempotencyKey: disputedKey, text: 'committed before fault', quiet: true });
    expect(retrySnap.messages.map((m) => [m.seq, m.text])).toEqual([
      [1, 'earlier ok'],
      [2, 'committed before fault'],
    ]);

    // Subsequent distinct message must allocate seq 3 cleanly.
    const nextSnap = ctx.rooms.send(room.id, { idempotencyKey: randomUUID(), text: 'after fault', quiet: true });
    expect(nextSnap.messages.map((m) => [m.seq, m.text])).toEqual([
      [1, 'earlier ok'],
      [2, 'committed before fault'],
      [3, 'after fault'],
    ]);

    await stop();

    // Restart with both SQLite authorities enabled: SQLite and memory match all 3 messages.
    const reopened = makeFixture({ dataDir, projDir: path.join(path.dirname(dataDir), 'project') });
    try {
      expect(reopened.ctx.rooms.unavailable).toBeUndefined();
      const restartedMsgs = reopened.ctx.rooms.snapshot(room.id).messages;
      expect(restartedMsgs.map((m) => [m.seq, m.text])).toEqual([
        [1, 'earlier ok'],
        [2, 'committed before fault'],
        [3, 'after fault'],
      ]);
      const replay = reopened.ctx.rooms.messageEventHistory(0);
      expect(replay.gap).toBe(false);
      expect(replay.events.filter((e) => e.conversationId === room.id).map((e) => e.messageSeq)).toEqual([1, 2, 3]);
    } finally {
      await reopened.stop();
    }
  });

  it('preserves queued message and delivery bookkeeping consistently across pre-commit abort, steady-state marker EIO, and restart', async () => {
    const { ctx, dataDir, projDir, createSession, stop } = makeFixture();
    // Stop dispatch pump so queued deliveries stay inspectable without starting any real provider.
    await ctx.rooms.stop();

    const claude = createSession('claude');
    const codex = createSession('codex');
    const { room } = ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Queued delivery consistency',
      claudeSessionId: claude.id,
      codexSessionId: codex.id,
    });
    const claudePart = room.participants.find((p) => p.sessionId === claude.id)!;

    const db = LatticeDb.open(dataDir);
    ctx.rooms.attachSharedSqlite(() => db);
    const markerPath = path.join(dataDir, 'rooms', 'sqlite-authority.json');
    const origRename = fs.renameSync;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      if (String(dst) === markerPath) {
        throw Object.assign(new Error('marker EIO'), { code: 'EIO' });
      }
      return origRename(src, dst);
    });

    try {
      // Pre-commit abort leaves 0 messages and 0 deliveries.
      db.rawDb.exec("CREATE TRIGGER la01_abort_queued BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'abort queued'); END;");
      const queuedKey = randomUUID();
      expect(() =>
        ctx.rooms.send(room.id, { idempotencyKey: queuedKey, text: 'hello queued', recipients: [claudePart.id], literal: true }),
      ).toThrow(/abort queued/);
      db.rawDb.exec('DROP TRIGGER la01_abort_queued');
      expect(ctx.rooms.snapshot(room.id).messages).toHaveLength(0);
      expect(ctx.rooms.snapshot(room.id).deliveries).toHaveLength(0);

      // Retry succeeds with marker EIO active and persists both message and queued delivery cleanly.
      const snap = ctx.rooms.send(room.id, { idempotencyKey: queuedKey, text: 'hello queued', recipients: [claudePart.id], literal: true });
      expect(snap.messages).toHaveLength(1);
      expect(snap.deliveries).toHaveLength(1);
      expect(snap.deliveries[0]!.messageSeq).toBe(1);
      expect(snap.deliveries[0]!.participantId).toBe(claudePart.id);
      expect(snap.deliveries[0]!.state).toBe('queued');

      const sqlState = new SqliteRoomStorage({ dataDir, db }).load().state;
      expect(sqlState.messages.filter((m) => m.roomId === room.id)).toHaveLength(1);
      expect(sqlState.deliveries.filter((d) => d.roomId === room.id)).toHaveLength(1);
      expect(verifyFullRoomsParity((ctx.rooms as unknown as { state: any }).state, db).equivalent).toBe(true);
    } finally {
      renameSpy.mockRestore();
      ctx.rooms.attachSharedSqlite(undefined);
      db.close();
      await stop();
    }

    // Reopen fresh context: queued unsent delivery recovers cleanly as held with matching message seq.
    const reopened = makeFixture({ dataDir, projDir });
    try {
      const snap = reopened.ctx.rooms.snapshot(room.id);
      expect(snap.messages.map((m) => [m.seq, m.text])).toEqual([[1, 'hello queued']]);
      expect(snap.deliveries).toHaveLength(1);
      expect(snap.deliveries[0]!.messageSeq).toBe(1);
      expect(snap.deliveries[0]!.state).toBe('held');
    } finally {
      await reopened.stop();
    }
  });

  it('supports combined v7 legacy fixture cutover, steady-state writes without marker rewrites, and verified rollback export', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'la01-v7-combined-'));
    tempDirs.push(root);
    const dataDir = path.join(root, 'data');
    const projDir = path.join(root, 'project');

    // Phase 1: create legacy v7 state (rooms.json + orchestration/state.json with both SQLite authorities OFF).
    const legacy = makeFixture({ dataDir, projDir, shadowDb: false, roomsSqlite: false, agentsSqlite: false });
    const claude = legacy.createSession('claude');
    const codex = legacy.createSession('codex');
    const { room } = legacy.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Legacy v7 room',
      claudeSessionId: claude.id,
      codexSessionId: codex.id,
    });
    legacy.ctx.rooms.send(room.id, { idempotencyKey: randomUUID(), text: 'legacy-msg-1', quiet: true });
    await legacy.stop();

    expect(fs.existsSync(path.join(dataDir, 'rooms', 'rooms.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'orchestration', 'state.json'))).toBe(true);

    // Phase 2: enable both SQLite authorities -> cuts over legacy v7 fixture, then perform steady-state sends.
    const cutover = makeFixture({ dataDir, projDir, shadowDb: true, roomsSqlite: true, agentsSqlite: true });
    const markerPath = path.join(dataDir, 'rooms', 'sqlite-authority.json');
    expect(fs.existsSync(markerPath)).toBe(true);
    const markerAtCutover = fs.readFileSync(markerPath, 'utf8');

    const origRename = fs.renameSync;
    let markerRewrites = 0;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      if (String(dst) === markerPath) {
        markerRewrites += 1;
        throw Object.assign(new Error('blocked marker rewrite'), { code: 'EIO' });
      }
      return origRename(src, dst);
    });
    try {
      cutover.ctx.rooms.send(room.id, { idempotencyKey: randomUUID(), text: 'sqlite-msg-2', quiet: true });
      cutover.ctx.rooms.send(room.id, { idempotencyKey: randomUUID(), text: 'sqlite-msg-3', quiet: true });
      expect(markerRewrites).toBe(0);
      expect(fs.readFileSync(markerPath, 'utf8')).toBe(markerAtCutover);
    } finally {
      renameSpy.mockRestore();
      await cutover.stop();
    }

    // Phase 3: rollback export succeeds cleanly and updates rooms/sqlite-authority.json with authoritative=false.
    const exported = exportSqliteRoomsToJson(dataDir);
    expect(exported.verifiedEquivalent).toBe(true);
    expect(exported.messagesCount).toBe(3);

    const postExportMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as RoomsSqliteAuthorityMarker;
    expect(postExportMarker.authoritative).toBe(false);
    expect(postExportMarker.exportedToJsonAt).toBe(exported.exportedAt);

    // Legacy JsonRoomStorage opens cleanly and sees all 3 messages.
    const legacyLoad = new JsonRoomStorage(dataDir).load();
    expect(legacyLoad.unavailable).toBeUndefined();
    expect(legacyLoad.state.messages.filter((m) => m.roomId === room.id).map((m) => [m.seq, m.text])).toEqual([
      [1, 'legacy-msg-1'],
      [2, 'sqlite-msg-2'],
      [3, 'sqlite-msg-3'],
    ]);
  });
});
