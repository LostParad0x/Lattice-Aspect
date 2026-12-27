import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import {
  AGENTS_CUTOVER_TRANSITION_FILE,
  LATTICE_AUTHORITY_MIN_READER,
  LATTICE_SCHEMA_VERSION,
  optionalMigrationTransitionPath,
  readLatticeSchemaMarker,
  writeLatticeSchemaMarker,
  writeOptionalMigrationTransition,
} from '../db/data-schema.js';
import { executeAgentsSqliteCutover, recoverInterruptedAgentsCutover } from '../agents/registry-cutover.js';
import { exportSqliteAgentsToJson } from '../agents/registry-export.js';
import { ensureAgentsSqliteCutover } from '../agents/managed/sqlite-store.js';
import { RevisionReviewStore } from './revision-reviews.js';
import { ORCH_SCHEMA, type OrchestrationState } from './store.js';
import { LatticeDb } from '../db/lattice-db.js';
import { LatticePersistenceOwner } from '../db/persistence-owner.js';
import { pageCookie } from '../lib/page-key.js';
import { ACTION_FENCE } from '../../shared/teams.js';
import { buildRoomShadowSnapshot } from './rooms-shadow-adapter.js';
import {
  doRoomsCutoverMarkersMatch,
  exportSqliteRoomsToJson,
  JsonRoomStorage,
  META_ROOMS_SQLITE_AUTHORITATIVE,
  META_ROOMS_SQLITE_AUTHORITY_JSON,
  recoverInterruptedRoomsCutover,
  ROOMS_CUTOVER_TRANSITION_FILE,
  SqliteRoomStorage,
  verifyFullRoomsParity,
} from './rooms-storage.js';
import { RoomService, type RoomState } from './rooms.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { submitLikeARuntime, waitFor } from '../__tests__/helpers.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXPORT_CLI_PATH = path.join(REPO_ROOT, 'scripts', 'export-sqlite-rooms.mjs');
const FAKE_IDENTITY: OwnedProcessIdentity = { pid: 704444, createdAt: '133700000000004444', executable: 'C:\\synthetic\\s4-rooms.exe' };

class ScriptedRuntime implements RuntimeAdapter {
  id = 's4-rooms-scripted';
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
      const reply = this.replies.shift() ?? `${this.provider} s4 reply`;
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

function makeTmpDir(prefix = 'lattice-s4-prep-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAppHarness(opts: {
  dataDir?: string;
  projectDir?: string;
  roomsSqlite?: boolean;
  roomsCompare?: boolean;
  shadowDb?: boolean;
  port?: number;
} = {}) {
  const root = opts.dataDir ? path.dirname(opts.dataDir) : makeTmpDir('lattice-s4-app-');
  const dataDir = opts.dataDir ?? path.join(root, 'data');
  const projectDir = opts.projectDir ?? path.join(root, 'project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const port = opts.port ?? 49411;
  const config = loadConfig({ dataDir, port, roots: [projectDir] });
  const ctx: AppContext = createContext(config, {
    seedReal: false,
    discoverVault: false,
    nativeHostFlags: {
      shadowDb: opts.shadowDb ?? true,
      roomsSqlite: opts.roomsSqlite ?? false,
      roomsCompare: opts.roomsCompare ?? false,
    },
  });
  if (!ctx.store.state.projects.some((p) => p.id === 'proj_s4')) {
    ctx.store.state.projects.push({ id: 'proj_s4', name: 'Stage 4 Project', rootPath: projectDir, archived: false } as any);
  }
  const managed = ctx.agents.managed!;
  const existing = managed.all();
  const cs = existing.find((s) => s.provider === 'claude') ?? managed.create({
    provider: 'claude',
    projectId: 'proj_s4',
    cwd: projectDir,
    idempotencyKey: randomUUID(),
    config: { model: 'fixture', policy: 'review', trustRuntime: true },
  });
  const xs = existing.find((s) => s.provider === 'codex') ?? managed.create({
    provider: 'codex',
    projectId: 'proj_s4',
    cwd: projectDir,
    idempotencyKey: randomUUID(),
    config: { model: 'fixture', policy: 'review', trustRuntime: true },
  });
  const app = createApp(ctx);
  const origin = `http://127.0.0.1:${port}`;
  const pageHeaders = () => ({
    cookie: pageCookie(port, ctx.page.key).split(';')[0]!,
    origin,
    'x-agentic-os-approval': ctx.orchestration.approvalToken,
    'content-type': 'application/json',
  });

  const stop = async () => {
    await ctx.rooms.stop();
    ctx.orchestration.stop();
    await ctx.tokenSessions?.stop();
    await ctx.nativeHosts?.stop();
  };
  cleanups.push(stop);

  return { root, dataDir, projectDir, port, origin, config, ctx, app, managed, cs, xs, pageHeaders, stop };
}

function buildRichRoomState(cwd: string): RoomState {
  const at1 = '2026-12-06T10:00:00.000Z';
  const at2 = '2026-12-06T10:01:00.000Z';
  const at3 = '2026-12-06T10:02:00.000Z';
  const roomId = 'a'.repeat(32);
  const teamId = 'b'.repeat(32);
  return {
    schemaVersion: 2,
    rooms: [
      {
        id: roomId,
        key: 'room-key-rich',
        version: 2,
        title: 'Rich Parity Room',
        cwd,
        projectId: 'proj_s4',
        teamId,
        participants: [
          {
            id: 'p11111111',
            handle: 'alpha',
            provider: 'claude',
            sessionId: 'c'.repeat(32),
            cursor: 2,
            seen: [3],
            color: 0,
            told: {
              sessionId: 'c'.repeat(32),
              at: at2,
              revision: 2,
              since: 1,
              rules: 'rules-hash-1',
              floor: true,
              parts: { objective: 'obj-hash-1' },
              items: { tasks: { t1: 'task-hash-1' } },
            },
          },
          {
            id: 'p22222222',
            handle: 'beta',
            provider: 'codex',
            sessionId: 'd'.repeat(32),
            cursor: 1,
            color: 1,
            removedAt: at3,
          },
        ],
        defaultRecipients: ['p11111111'],
        ordering: 'sequential',
        floor: 'open',
        openTurns: 12,
        revision: 3,
        createdAt: at1,
        updatedAt: at3,
      },
    ],
    messages: [
      {
        seq: 1,
        roomId,
        author: 'user',
        text: '@alpha inspect parity',
        at: at1,
        recipients: ['p11111111'],
        key: 'msg-key-1',
        externalMentions: ['aura'],
      },
      {
        seq: 2,
        roomId,
        author: 'p11111111',
        text: 'Parity looks solid.',
        at: at2,
        replyTo: 1,
        deliveryId: 'deliv-rich-1',
        outcome: 'finished',
      },
    ],
    deliveries: [
      {
        id: 'deliv-rich-1',
        roomId,
        messageSeq: 1,
        participantId: 'p11111111',
        sessionId: 'c'.repeat(32),
        key: `room:${roomId}:deliv-rich-1`,
        state: 'finished',
        actionId: '11111111-1111-4111-8111-111111111111',
        contextSeqs: [1],
        contextFrom: 1,
        contextTo: 1,
        contextHash: 'e'.repeat(64),
        omitted: 0,
        submitted: true,
        replySeq: 2,
        taskId: 't11111111',
        automated: true,
        depth: 1,
        teamRevision: 2,
        choice: true,
        peer: false,
        passed: false,
        brief: 'changes',
        createdAt: at1,
        updatedAt: at2,
      },
      {
        id: 'deliv-rich-2',
        roomId,
        messageSeq: 2,
        participantId: 'p22222222',
        sessionId: 'd'.repeat(32),
        key: `room:${roomId}:deliv-rich-2`,
        state: 'held',
        error: 'Stopped before delivery reached runtime.',
        choice: true,
        peer: true,
        passed: false,
        depth: 2,
        createdAt: at2,
        updatedAt: at3,
      },
    ],
    nextSeq: { [roomId]: 3 },
    teams: [
      {
        id: teamId,
        key: 'team-key-rich',
        name: 'Parity Team',
        objective: 'Verify full delivery-inclusive parity',
        projectId: 'proj_s4',
        cwd,
        isolation: 'shared',
        parallel: 2,
        revision: 2,
        conversations: [roomId],
        participants: [
          { id: 'p11111111', handle: 'alpha', provider: 'claude', sessionId: 'c'.repeat(32), role: 'Implementer', color: 0, cwd, worktree: false },
          { id: 'p22222222', handle: 'beta', provider: 'codex', sessionId: 'd'.repeat(32), role: 'Reviewer', color: 1, cwd, worktree: false, removedAt: at3 },
        ],
        decisions: [],
        context: [],
        createdAt: at1,
        updatedAt: at3,
      } as any,
    ],
    tasks: [
      {
        id: 't11111111',
        key: 'task-key-1',
        teamId,
        number: 1,
        title: 'Verify parity',
        detail: 'Include deliveries, rosters, tasks, teams',
        acceptance: ['Zero drops IN and OUT'],
        kind: 'implement',
        owner: 'p11111111',
        status: 'done',
        dependsOn: [],
        roomId,
        createdAt: at1,
        updatedAt: at2,
      } as any,
    ],
    actions: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        teamId,
        roomId,
        seq: 2,
        index: 0,
        by: 'p11111111',
        deliveryId: 'deliv-rich-1',
        action: { action: 'propose_task', title: 'Follow-up parity audit', owner: 'beta' },
        fate: 'applied',
        decidedBy: 'status-report',
        effects: ['Proposed task T2'],
        at: at2,
        decidedAt: at2,
      },
    ],
    activity: [
      {
        id: '33333333-3333-4333-8333-333333333333',
        teamId,
        at: at1,
        kind: 'team',
        text: 'Created Parity Team',
        by: 'user',
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        teamId,
        at: at2,
        kind: 'action',
        text: '@alpha proposed Follow-up parity audit',
        by: 'p11111111',
        roomId,
        seq: 2,
      },
    ],
    artifacts: [
      {
        teamId,
        kind: 'finding',
        label: 'Parity artifact',
        by: 'p11111111',
        taskId: 't11111111',
        at: at2,
        detail: 'All collections present',
        roomId,
        seq: 2,
      },
    ],
  };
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

describe('Stage 4 preparation (SQLite rooms export, startup lock guard, v1 stale protection, delivery-inclusive parity)', () => {
  it('1. exposes page-key + approval guarded POST /api/rooms/export-sqlite and read-only guard status payload on GET /api/rooms', async () => {
    const root = makeTmpDir('lattice-s4-api-export-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    // Step 1: Cutover to SQLite and create a team + room + message + task
    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    await hSql.ctx.nativeHosts!.start();
    const team = hSql.ctx.rooms.teams.create({
      idempotencyKey: randomUUID(),
      name: 'Export API Team',
      objective: 'Test API export route',
      projectId: 'proj_s4',
      isolation: 'shared',
      participants: [
        { sessionId: hSql.cs.id, handle: 'alpha', role: 'Builder' },
        { sessionId: hSql.xs.id, handle: 'beta', role: 'Reviewer' },
      ],
    });
    const roomId = team.team.conversations[0]!;
    hSql.ctx.rooms.teams.createTask(team.team.id, { key: randomUUID(), title: 'Ship verified export', owner: 'alpha' });
    hSql.ctx.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'committed in sqlite', quiet: true });
    await hSql.stop();

    // Step 2: Turn LATTICE_NATIVE_ROOMS_SQLITE OFF without exporting -> read-only guard active
    const hOff = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: true });
    const listBefore = await hOff.app.request(`${hOff.origin}/api/rooms`, {
      headers: { cookie: hOff.pageHeaders().cookie },
    });
    expect(listBefore.status).toBe(200);
    const listBeforeJson = await listBefore.json() as any;
    expect(listBeforeJson.rooms).toEqual([]);
    expect(listBeforeJson.readOnly).toMatch(/SQLite/i);
    expect(listBeforeJson.storage).toMatchObject({
      backend: 'json',
      authoritativeStore: 'refused-rollback',
      canExportSqlite: true,
      exportEndpoint: '/api/rooms/export-sqlite',
    });
    expect(listBeforeJson.storage.exportCommand).toContain('export-sqlite-rooms.mjs');

    // Guard check A: missing page key -> 403
    const noKey = await hOff.app.request(`${hOff.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: { origin: hOff.origin, 'x-agentic-os-approval': hOff.ctx.orchestration.approvalToken },
    });
    expect(noKey.status).toBe(403);

    // Guard check B: page key present, missing approval token -> 403
    const noApproval = await hOff.app.request(`${hOff.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: { cookie: hOff.pageHeaders().cookie, origin: hOff.origin },
    });
    expect(noApproval.status).toBe(403);

    // Guard check C: page key + trusted Origin + approval token -> 200 OK & reloads RoomService cleanly
    const exportedRes = await hOff.app.request(`${hOff.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hOff.pageHeaders(),
    });
    expect(exportedRes.status).toBe(200);
    const exportedJson = await exportedRes.json() as any;
    expect(exportedJson.ok).toBe(true);
    expect(exportedJson.reloaded).toBe(true);
    expect(exportedJson.export).toMatchObject({
      verifiedEquivalent: true,
      roomsCount: 1,
      messagesCount: 1,
      teamsCount: 1,
      tasksCount: 1,
    });

    // Rooms are immediately readable and writable in JSON mode
    const listAfter = await hOff.app.request(`${hOff.origin}/api/rooms`, {
      headers: { cookie: hOff.pageHeaders().cookie },
    });
    expect(listAfter.status).toBe(200);
    const listAfterJson = await listAfter.json() as any;
    expect(listAfterJson.readOnly).toBeNull();
    expect(listAfterJson.rooms).toHaveLength(1);
    expect(listAfterJson.storage).toMatchObject({
      backend: 'json',
      authoritativeStore: 'legacy-json',
    });
    hOff.ctx.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'written after API export', quiet: true });
    expect(hOff.ctx.rooms.snapshot(roomId).messages.map((m) => m.text)).toEqual([
      'committed in sqlite',
      'written after API export',
    ]);
    await hOff.stop();

    // Pure legacy JSON folder (no SQLite DB) refuses export with 409 CONFLICT without clobbering rooms.json
    const hPureJson = makeAppHarness({ roomsSqlite: false, shadowDb: false });
    const pureRoom = hPureJson.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Pure JSON Room',
      claudeSessionId: hPureJson.cs.id,
      codexSessionId: hPureJson.xs.id,
    });
    const pureExport = await hPureJson.app.request(`${hPureJson.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hPureJson.pageHeaders(),
    });
    expect(pureExport.status).toBe(409);
    const pureExportJson = await pureExport.json() as any;
    expect(pureExportJson.code).toBe('CONFLICT');
    expect(hPureJson.ctx.rooms.snapshot(pureRoom.room.id).room.title).toBe('Pure JSON Room');
    await hPureJson.stop();
  });

  it('1c. Orion Section 19: refuses POST /api/rooms/export-sqlite and export helper with 409 CONFLICT whenever legacy JSON is authoritative (including default-off shadow copy with rows)', async () => {
    const root = makeTmpDir('lattice-s4-orion-s19-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    fs.mkdirSync(path.join(dataDir, 'rooms'), { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    // Seed rich legacy JSON state with teams, tasks, deliveries, actions, and activity.
    const rich = buildRichRoomState(projectDir);
    const roomsJsonPath = path.join(dataDir, 'rooms', 'rooms.json');
    const originalBytes = JSON.stringify(rich);
    fs.writeFileSync(roomsJsonPath, originalBytes, 'utf8');

    // Start app in default-OFF mode (roomsSqlite: false) with shadowDb: true so SQLite holds shadow rows!
    const hOff = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: true });
    await hOff.ctx.nativeHosts!.start();
    const persistence = hOff.ctx.nativeHosts!.persistence!;
    const mirrorResult = persistence.mirrorRooms(buildRoomShadowSnapshot(hOff.ctx.rooms.shadowSnapshot()));
    expect(mirrorResult).toEqual({ mirrored: true });

    // Confirm SQLite shadow tables genuinely have rows while legacy JSON remains authoritative.
    const shadowCount = Number(
      (persistence.db.rawDb.prepare('SELECT COUNT(*) AS cnt FROM room_shadow_meta WHERE legacy_room_id IS NOT NULL').get() as { cnt: number }).cnt,
    );
    expect(shadowCount).toBe(1);
    expect(hOff.ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('legacy-json');

    const beforeBytes = fs.readFileSync(roomsJsonPath, 'utf8');
    const beforeParsed = JSON.parse(beforeBytes) as RoomState;
    expect(beforeParsed.teams).toHaveLength(1);
    expect(beforeParsed.tasks).toHaveLength(1);
    expect(beforeParsed.deliveries).toHaveLength(2);
    expect(beforeParsed.actions).toHaveLength(1);
    expect(beforeParsed.activity).toHaveLength(2);

    // 1. HTTP route MUST refuse with 409 CONFLICT
    const routeRes = await hOff.app.request(`${hOff.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hOff.pageHeaders(),
    });
    expect(routeRes.status).toBe(409);
    const routeJson = await routeRes.json() as any;
    expect(routeJson.code).toBe('CONFLICT');

    // 2. Underlying helper MUST also refuse with CONFLICT even when passed the live DB containing shadow rows
    let helperErr: (Error & { code?: string }) | undefined;
    try {
      exportSqliteRoomsToJson(dataDir, { db: persistence.db });
    } catch (err) {
      helperErr = err as Error & { code?: string };
    }
    expect(helperErr).toBeDefined();
    expect(helperErr?.code).toBe('CONFLICT');

    // 3. rooms/rooms.json MUST remain byte-for-byte untouched with ALL teams, tasks, deliveries, actions, and activity preserved!
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(beforeBytes);
    await hOff.stop();

    // 4. Standalone CLI MUST also refuse (exit code 1, CONFLICT) and leave rooms.json untouched
    let cliExit = 0;
    let cliStderr = '';
    try {
      execFileSync(process.execPath, [EXPORT_CLI_PATH, '--data-dir', dataDir, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      cliExit = err.status ?? 1;
      cliStderr = String(err.stderr ?? '');
    }
    expect(cliExit).toBe(1);
    expect(cliStderr).toContain('CONFLICT');
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(beforeBytes);

    // 5. Active SQLite mode MUST refuse POST /api/rooms/export-sqlite (409 CONFLICT, Aura Section 36 A3),
    //    then restarting with roomsSqlite OFF enters refused-rollback where export succeeds (200 OK),
    //    and once relinquished (legacy JSON authoritative again), a subsequent export MUST refuse with 409 CONFLICT!
    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    await hSql.ctx.nativeHosts!.start();
    expect(hSql.ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    const sentinelWhileLive = fs.readFileSync(roomsJsonPath, 'utf8');
    const liveRefusedRes = await hSql.app.request(`${hSql.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hSql.pageHeaders(),
    });
    expect(liveRefusedRes.status).toBe(409);
    const liveRefusedJson = await liveRefusedRes.json() as any;
    expect(liveRefusedJson.code).toBe('CONFLICT');
    expect(hSql.ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(sentinelWhileLive);
    await hSql.stop();

    const hRollback = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: true });
    await hRollback.ctx.nativeHosts!.start();
    expect(hRollback.ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
    const authExportRes = await hRollback.app.request(`${hRollback.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hRollback.pageHeaders(),
    });
    expect(authExportRes.status).toBe(200);
    const authExportJson = await authExportRes.json() as any;
    expect(authExportJson.ok).toBe(true);
    expect(authExportJson.reloaded).toBe(true);
    expect(authExportJson.export.verifiedEquivalent).toBe(true);

    // Second immediate export after SQLite relinquished authority MUST refuse with 409 CONFLICT!
    const secondExportRes = await hRollback.app.request(`${hRollback.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hRollback.pageHeaders(),
    });
    expect(secondExportRes.status).toBe(409);
    const secondExportJson = await secondExportRes.json() as any;
    expect(secondExportJson.code).toBe('CONFLICT');
    await hRollback.stop();

    // 6. Post-export default-OFF mode with newer JSON writes MUST refuse export (409 CONFLICT) and preserve newer work!
    const hPostExport = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: true });
    await hPostExport.ctx.nativeHosts!.start();
    const roomId = rich.rooms[0]!.id;
    hPostExport.ctx.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'newer-json-after-export', quiet: true });
    const postExportBytes = fs.readFileSync(roomsJsonPath, 'utf8');
    expect(postExportBytes).toContain('newer-json-after-export');

    const staleExportRes = await hPostExport.app.request(`${hPostExport.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hPostExport.pageHeaders(),
    });
    expect(staleExportRes.status).toBe(409);
    expect((await staleExportRes.json() as any).code).toBe('CONFLICT');
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(postExportBytes);
    await hPostExport.stop();
  }, 30_000);

  it('1b. runs standalone CLI script scripts/export-sqlite-rooms.mjs to export & verify SQLite rooms back to JSON', async () => {
    expect(fs.existsSync(EXPORT_CLI_PATH)).toBe(true);
    const root = makeTmpDir('lattice-s4-cli-export-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true });
    await hSql.ctx.nativeHosts!.start();
    const created = hSql.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'CLI Export Room',
      claudeSessionId: hSql.cs.id,
      codexSessionId: hSql.xs.id,
    });
    hSql.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'hello via sqlite', quiet: true });
    await hSql.stop();

    const stdout = execFileSync(process.execPath, [EXPORT_CLI_PATH, '--data-dir', dataDir, '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const parsed = JSON.parse(stdout.trim());
    expect(parsed).toMatchObject({
      ok: true,
      verifiedEquivalent: true,
      roomsCount: 1,
      messagesCount: 1,
    });

    const hOff = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: false });
    expect(hOff.ctx.rooms.readOnlyReason).toBeUndefined();
    expect(hOff.ctx.rooms.snapshot(created.room.id).messages.map((m) => m.text)).toEqual(['hello via sqlite']);
    await hOff.stop();
  }, 30_000);

  it('2. never throws WRITER_LOCKED when SqliteRoomStorage saves concurrently during LatticePersistenceOwner.open startup window', async () => {
    const dataDir = makeTmpDir('lattice-s4-startup-lock-');
    const storage = new SqliteRoomStorage({ dataDir });
    const rich = buildRichRoomState(dataDir);

    // Kick off async owner startup (acquires lattice.writer.lock synchronously, then awaits OS named pipe / UDS bind).
    const openPromise = LatticePersistenceOwner.open(dataDir);
    void openPromise.then((o) => { cleanups.push(() => o.close()); }, () => undefined);

    // Synchronously save on the same tick BEFORE openPromise resolves (exact persistence-owner.ts:248-296 race window!).
    expect(() => storage.save(rich)).not.toThrow();

    const owner = await openPromise;
    expect(owner.isOpen).toBe(true);

    // Data saved during startup window is durably committed in SQLite.
    const parity = verifyFullRoomsParity(rich, owner.db);
    expect(parity.equivalent).toBe(true);

    // External direct LatticeDb.open MUST still be deterministically blocked with WRITER_LOCKED.
    expect(() => LatticeDb.open(dataDir)).toThrow(/WRITER_LOCKED|writer lock/i);
  });

  it('3. protects older builds and v1 from silently reading or writing stale rooms.json after SQLite cutover', async () => {
    // Case A: Cutover from pre-existing schema 2 rooms.json
    const rootA = makeTmpDir('lattice-s4-v1-cutover-');
    const dataDirA = path.join(rootA, 'data');
    const projectDirA = path.join(rootA, 'project');

    const hJson = makeAppHarness({ dataDir: dataDirA, projectDir: projectDirA, roomsSqlite: false, shadowDb: false });
    const room = hJson.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Pre-Cutover Room',
      claudeSessionId: hJson.cs.id,
      codexSessionId: hJson.xs.id,
    });
    hJson.ctx.rooms.send(room.room.id, { idempotencyKey: randomUUID(), text: 'stale-json-message', quiet: true });
    await hJson.stop();

    const hSql = makeAppHarness({ dataDir: dataDirA, projectDir: projectDirA, roomsSqlite: true, shadowDb: true });
    await hSql.ctx.nativeHosts!.start();
    hSql.ctx.rooms.send(room.room.id, { idempotencyKey: randomUUID(), text: 'authoritative-sqlite-message', quiet: true });
    await hSql.stop();

    // Inspect rooms.json directly as an older build / v1 would (ignoring sqlite-authority.json & lattice/schema.json):
    const roomsJsonPathA = path.join(dataDirA, 'rooms', 'rooms.json');
    expect(fs.existsSync(roomsJsonPathA)).toBe(true);
    const rawDiskA = JSON.parse(fs.readFileSync(roomsJsonPathA, 'utf8'));
    expect(rawDiskA.schemaVersion).toBeGreaterThan(2);
    expect(rawDiskA.sqliteAuthoritative).toBe(true);
    expect(JSON.stringify(rawDiskA)).not.toContain('stale-json-message');

    // Simulate an older build / v1 reading rooms.json via loadRaw() (no sqlite-authority.json awareness):
    const olderReadA = new JsonRoomStorage(dataDirA).loadRaw();
    expect(olderReadA.state.rooms).toEqual([]);
    expect(olderReadA.unavailable).toMatch(/newer Lattice Aspect|SQLite/i);

    // Case B: Fresh SQLite-only folder (no prior rooms.json) also writes sentinel so older builds cannot create parallel rooms.json
    const rootB = makeTmpDir('lattice-s4-v1-fresh-');
    const dataDirB = path.join(rootB, 'data');
    const projectDirB = path.join(rootB, 'project');
    const hFreshSql = makeAppHarness({ dataDir: dataDirB, projectDir: projectDirB, roomsSqlite: true, shadowDb: true });
    await hFreshSql.ctx.nativeHosts!.start();
    hFreshSql.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Fresh SQLite Room',
      claudeSessionId: hFreshSql.cs.id,
      codexSessionId: hFreshSql.xs.id,
    });
    await hFreshSql.stop();

    const roomsJsonPathB = path.join(dataDirB, 'rooms', 'rooms.json');
    expect(fs.existsSync(roomsJsonPathB)).toBe(true);
    const rawDiskB = JSON.parse(fs.readFileSync(roomsJsonPathB, 'utf8'));
    expect(rawDiskB.schemaVersion).toBeGreaterThan(2);
    expect(rawDiskB.sqliteAuthoritative).toBe(true);
    const olderReadB = new JsonRoomStorage(dataDirB).loadRaw();
    expect(olderReadB.state.rooms).toEqual([]);
    expect(olderReadB.unavailable).toMatch(/newer Lattice Aspect|SQLite/i);
  });

  it('4. verifies full delivery-inclusive parity both IN (JSON -> SQLite) and OUT (SQLite -> JSON) across full off->on->work->off->export->work->on lifecycle', async () => {
    const dataDir = makeTmpDir('lattice-s4-parity-');
    const rich = buildRichRoomState(dataDir);

    // 4a. Unit verification: verifyFullRoomsParity catches missing/extra/mutated deliveries, rosters, tasks
    const storage = new SqliteRoomStorage({ dataDir });
    storage.save(rich);
    const db = LatticeDb.open(dataDir);
    cleanups.push(() => db.close());

    const exact = verifyFullRoomsParity(rich, db);
    expect(exact.equivalent).toBe(true);
    expect(exact.checkedDeliveries).toBe(2);
    expect(exact.checkedTasks).toBe(1);
    expect(exact.checkedTeams).toBe(1);

    // Mutate delivery state / contextFrom -> MUST detect delivery mismatch
    const mutatedDelivery: RoomState = structuredClone(rich);
    mutatedDelivery.deliveries[0]!.contextFrom = 99;
    mutatedDelivery.deliveries[0]!.state = 'failed';
    const delivDiff = verifyFullRoomsParity(mutatedDelivery, db);
    expect(delivDiff.equivalent).toBe(false);
    expect(delivDiff.mismatchedDeliveries.length).toBeGreaterThan(0);

    // Drop a delivery -> MUST detect extra delivery in SQLite
    const droppedDelivery: RoomState = {
      ...structuredClone(rich),
      deliveries: [structuredClone(rich.deliveries[0]!)],
    };
    const missingDiff = verifyFullRoomsParity(droppedDelivery, db);
    expect(missingDiff.equivalent).toBe(false);
    expect(missingDiff.extraDeliveries).toContain('deliv-rich-2');

    // Mutate participant roster handle -> MUST detect roster mismatch
    const mutatedRoster: RoomState = structuredClone(rich);
    mutatedRoster.rooms[0]!.participants[0]!.cursor = 999;
    const rosterDiff = verifyFullRoomsParity(mutatedRoster, db);
    expect(rosterDiff.equivalent).toBe(false);
    expect(rosterDiff.mismatchedRooms.length).toBeGreaterThan(0);

    // Mutate actions & activity -> MUST detect aux drift
    const mutatedAux: RoomState = structuredClone(rich);
    mutatedAux.actions = [];
    mutatedAux.activity = [];
    const auxDiff = verifyFullRoomsParity(mutatedAux, db);
    expect(auxDiff.equivalent).toBe(false);
    expect(auxDiff.mismatchedAux).toContain('actions');
    expect(auxDiff.mismatchedAux).toContain('activity');

    // Export OUT refusal: corrupt turn_reservations state in SQLite so delivery parity fails -> MUST throw EXPORT_VERIFICATION_FAILED,
    // retain SQLite authority, AND leave the schemaVersion: 3 sentinel on rooms/rooms.json byte-for-byte untouched!
    const sentinelPath = path.join(dataDir, 'rooms', 'rooms.json');
    const sentinelBeforeFail = fs.readFileSync(sentinelPath, 'utf8');
    expect(JSON.parse(sentinelBeforeFail)).toMatchObject({ schemaVersion: 3, sqliteAuthoritative: true });
    db.transaction((raw) => {
      raw.prepare("UPDATE turn_reservations SET state = 'cancelled' WHERE trigger_seq = 1").run();
    });
    expect(() => exportSqliteRoomsToJson(dataDir, { db })).toThrow(/parity verification|EXPORT_VERIFICATION_FAILED/i);
    expect(fs.readFileSync(sentinelPath, 'utf8')).toBe(sentinelBeforeFail);
    const stillAuth = db.rawDb
      .prepare("SELECT value FROM metadata WHERE key = 'rooms_sqlite_authoritative'")
      .get() as { value?: string } | undefined;
    expect(stillAuth?.value).toBe('1');

    db.close();

    // 4a-bis. Import IN refusal: an orphaned delivery in legacy rooms.json that would be dropped going into SQLite
    //         MUST fail parity verification going IN, leaving rooms.json untouched (not replaced by sentinel) and SQLite non-authoritative!
    const badInDir = makeTmpDir('lattice-s4-bad-import-');
    const badRoomsDir = path.join(badInDir, 'rooms');
    fs.mkdirSync(badRoomsDir, { recursive: true });
    const badState: RoomState = structuredClone(rich);
    badState.deliveries.push({
      ...structuredClone(rich.deliveries[0]!),
      id: 'deliv-orphan-drop',
      roomId: 'f'.repeat(32),
    });
    const badJsonPath = path.join(badRoomsDir, 'rooms.json');
    const badJsonBytes = JSON.stringify(badState);
    fs.writeFileSync(badJsonPath, badJsonBytes);
    const badStorage = new SqliteRoomStorage({ dataDir: badInDir });
    const badLoaded = badStorage.load();
    expect(badLoaded.unavailable).toMatch(/failed parity verification/i);
    expect(badLoaded.unavailable).toMatch(/missing deliveries/i);
    // Legacy rooms.json MUST remain byte-for-byte untouched (not replaced by sentinel!)
    expect(fs.readFileSync(badJsonPath, 'utf8')).toBe(badJsonBytes);
    // SQLite MUST NOT have been marked authoritative!
    const badRoDb = LatticeDb.open(badInDir, { readOnly: true });
    try {
      const authRow = badRoDb.rawDb
        .prepare("SELECT value FROM metadata WHERE key = 'rooms_sqlite_authoritative'")
        .get() as { value?: string } | undefined;
      expect(authRow?.value).not.toBe('1');
    } finally {
      badRoDb.close();
    }

    // 4b. Full end-to-end lifecycle with REAL deliveries (ScriptedRuntime):
    //     OFF (work + delivery) -> ON (verified cutover IN) -> SQLite work + delivery ->
    //     OFF (refused) -> verified export OUT (deliveries verified) ->
    //     OFF (JSON work + delivery) -> ON (verified re-entry import IN)
    const root = makeTmpDir('lattice-s4-lifecycle-');
    const lifeData = path.join(root, 'data');
    const lifeProj = path.join(root, 'project');
    fs.mkdirSync(lifeData, { recursive: true });
    fs.mkdirSync(lifeProj, { recursive: true });

    const openLifecycle = (roomsSqlite: boolean) => {
      const cfg = loadConfig({ dataDir: lifeData, port: 49412, roots: [lifeProj] });
      const ctx = createContext(cfg, { seedReal: false, discoverVault: false });
      void ctx.rooms.stop();
      if (!ctx.store.state.projects.some((p) => p.id === 'proj_life')) {
        ctx.store.state.projects.push({ id: 'proj_life', name: 'Lifecycle Project', rootPath: lifeProj, archived: false } as any);
      }
      const fakeClaude = new ScriptedRuntime('claude');
      const fakeCodex = new ScriptedRuntime('codex');
      const managed = new ManagedSessions({
        config: cfg,
        store: ctx.store,
        providers: ctx.providers,
        operations: ctx.orchestration.store,
        files: ctx.files,
        notes: ctx.notes,
        adapters: { claude: fakeClaude, codex: fakeCodex },
        checkWriter: async () => undefined,
        inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector,
      });
      const existing = managed.all();
      const cs = existing.find((s) => s.provider === 'claude') ?? managed.create({
        provider: 'claude',
        projectId: 'proj_life',
        cwd: lifeProj,
        idempotencyKey: 'life-claude-01',
        config: { model: 'fixture', policy: 'review', trustRuntime: true },
      });
      const xs = existing.find((s) => s.provider === 'codex') ?? managed.create({
        provider: 'codex',
        projectId: 'proj_life',
        cwd: lifeProj,
        idempotencyKey: 'life-codex-01',
        config: { model: 'fixture', policy: 'review', trustRuntime: true },
      });
      const rooms = new RoomService({
        dataDir: lifeData,
        managed,
        drafts: ctx.drafts,
        files: ctx.files,
        notes: ctx.notes,
        projects: () => ctx.store.state.projects,
        floor: 'addressed',
        tickMs: 25,
        storageBackend: roomsSqlite ? 'sqlite' : 'json',
      });
      rooms.start();
      const close = async () => {
        await rooms.stop();
        await managed.shutdown();
        managed.detachForQuit(false);
        ctx.orchestration.stop();
        await ctx.tokenSessions?.stop();
      };
      cleanups.push(close);
      return { rooms, fakeClaude, fakeCodex, cs, xs, close };
    };

    // Phase 1: OFF (JSON) -> create team, task, send message with real delivery + real action + activity
    const p1 = openLifecycle(false);
    p1.fakeClaude.replies.push(
      `json-phase-reply\n\`\`\`${ACTION_FENCE}\n[{"action":"propose_task","title":"Phase 1 proposed follow-up","owner":"beta"}]\n\`\`\``,
    );
    const team = p1.rooms.teams.create({
      idempotencyKey: randomUUID(),
      name: 'Lifecycle Team',
      objective: 'Prove full off->on->off->export->off->on delivery parity',
      projectId: 'proj_life',
      isolation: 'shared',
      participants: [
        { sessionId: p1.cs.id, handle: 'alpha', role: 'Builder' },
        { sessionId: p1.xs.id, handle: 'beta', role: 'Reviewer' },
      ],
    });
    const roomId = team.team.conversations[0]!;
    p1.rooms.teams.createTask(team.team.id, { key: randomUUID(), title: 'Phase 1 task', owner: 'alpha' });
    p1.rooms.send(roomId, { idempotencyKey: randomUUID(), text: '@alpha phase 1 in json' });
    await waitFor(() => p1.rooms.snapshot(roomId).deliveries.some((d) => d.state === 'finished'), 10_000);
    const p1TeamSnap = p1.rooms.teams.snapshot(team.team.id);
    expect(p1TeamSnap.actions.length).toBeGreaterThanOrEqual(1);
    expect(p1TeamSnap.activity.length).toBeGreaterThanOrEqual(2);
    const p1ActionIds = p1TeamSnap.actions.map((a) => a.id);
    const p1ActivityCount = p1TeamSnap.activity.length;
    await p1.close();

    // Phase 2: ON (SQLite) -> verified cutover IN, add SQLite delivery + task + action + activity
    const p2 = openLifecycle(true);
    expect(p2.rooms.readOnlyReason).toBeUndefined();
    expect(p2.rooms.snapshot(roomId).deliveries).toHaveLength(1);
    expect(p2.rooms.teams.snapshot(team.team.id).actions.map((a) => a.id)).toEqual(p1ActionIds);
    expect(p2.rooms.teams.snapshot(team.team.id).activity.length).toBe(p1ActivityCount);
    p2.fakeCodex.replies.push(
      `sqlite-phase-reply\n\`\`\`${ACTION_FENCE}\n[{"action":"propose_task","title":"Phase 2 sqlite follow-up","owner":"alpha"}]\n\`\`\``,
    );
    p2.rooms.teams.createTask(team.team.id, { key: randomUUID(), title: 'Phase 2 task', owner: 'beta' });
    p2.rooms.send(roomId, { idempotencyKey: randomUUID(), text: '@beta phase 2 in sqlite' });
    await waitFor(() => p2.rooms.snapshot(roomId).deliveries.filter((d) => d.state === 'finished').length === 2, 10_000);
    const p2TeamSnap = p2.rooms.teams.snapshot(team.team.id);
    expect(p2TeamSnap.actions.length).toBe(p1ActionIds.length + 1);
    expect(p2TeamSnap.activity.length).toBeGreaterThan(p1ActivityCount);
    const p2ActionIds = p2TeamSnap.actions.map((a) => a.id);
    const p2ActivityIds = p2TeamSnap.activity.map((a) => a.id);
    const p2TaskCount = p2TeamSnap.tasks.length;
    await p2.close();

    // Phase 3: OFF without export -> refused read-only
    const p3 = openLifecycle(false);
    expect(p3.rooms.readOnlyReason).toMatch(/SQLite/i);
    await p3.close();

    // Phase 4: Verified export OUT (verifies deliveries, tasks, teams, actions, activity, rosters)
    const exp = exportSqliteRoomsToJson(lifeData);
    expect(exp.verifiedEquivalent).toBe(true);
    expect(exp.roomsCount).toBe(1);
    expect(exp.messagesCount).toBe(4);
    expect(exp.deliveriesCount).toBe(2);
    expect(exp.teamsCount).toBe(1);
    expect(exp.tasksCount).toBe(p2TaskCount);

    // Phase 5: OFF (JSON) after verified export -> all deliveries, tasks, actions, and activity intact; write 3rd delivery + action in JSON
    const p5 = openLifecycle(false);
    expect(p5.rooms.readOnlyReason).toBeUndefined();
    expect(p5.rooms.snapshot(roomId).deliveries).toHaveLength(2);
    const p5Before = p5.rooms.teams.snapshot(team.team.id);
    expect(p5Before.tasks).toHaveLength(p2TaskCount);
    expect(p5Before.actions.map((a) => a.id)).toEqual(p2ActionIds);
    expect(p5Before.activity.map((a) => a.id)).toEqual(p2ActivityIds);
    p5.fakeClaude.replies.push(
      `post-export-json-reply\n\`\`\`${ACTION_FENCE}\n[{"action":"propose_task","title":"Phase 5 json follow-up","owner":"beta"}]\n\`\`\``,
    );
    p5.rooms.send(roomId, { idempotencyKey: randomUUID(), text: '@alpha phase 5 after export' });
    await waitFor(() => p5.rooms.snapshot(roomId).deliveries.filter((d) => d.state === 'finished').length === 3, 10_000);
    const p5After = p5.rooms.teams.snapshot(team.team.id);
    expect(p5After.actions.length).toBe(p2ActionIds.length + 1);
    const p5ActionIds = p5After.actions.map((a) => a.id);
    const p5ActivityIds = p5After.activity.map((a) => a.id);
    const p5TaskCount = p5After.tasks.length;
    await p5.close();

    // Phase 6: ON (SQLite re-entry) -> imports post-export JSON work, 3rd delivery, actions, and activity with verified parity IN!
    const p6 = openLifecycle(true);
    expect(p6.rooms.readOnlyReason).toBeUndefined();
    const finalSnap = p6.rooms.snapshot(roomId);
    expect(finalSnap.deliveries).toHaveLength(3);
    expect(finalSnap.deliveries.every((d) => d.state === 'finished')).toBe(true);
    expect(finalSnap.messages.map((m) => m.text.split('\n')[0])).toEqual([
      'phase 1 in json',
      'json-phase-reply',
      'phase 2 in sqlite',
      'sqlite-phase-reply',
      'phase 5 after export',
      'post-export-json-reply',
    ]);
    expect(finalSnap.messages[1]!.text).toContain('Phase 1 proposed follow-up');
    expect(finalSnap.messages[3]!.text).toContain('Phase 2 sqlite follow-up');
    expect(finalSnap.messages[5]!.text).toContain('Phase 5 json follow-up');
    const finalTeamSnap = p6.rooms.teams.snapshot(team.team.id);
    expect(finalTeamSnap.tasks).toHaveLength(p5TaskCount);
    expect(finalTeamSnap.actions.map((a) => a.id)).toEqual(p5ActionIds);
    expect(finalTeamSnap.activity.map((a) => a.id)).toEqual(p5ActivityIds);
    await p6.close();
  }, 30_000);

  it('5. enforces atomic writes and bounded pre-overwrite backups (<= 3) across repeated cutover and export cycles', () => {
    const dataDir = makeTmpDir('lattice-s4-bounded-bak-');
    const roomsDir = path.join(dataDir, 'rooms');
    const roomsJsonPath = path.join(roomsDir, 'rooms.json');
    fs.mkdirSync(roomsDir, { recursive: true });

    const base = buildRichRoomState(dataDir);
    let tick = 0;
    const nextNow = () => new Date(Date.parse('2026-12-06T12:00:00.000Z') + (++tick) * 1000);

    for (let i = 1; i <= 5; i += 1) {
      const state: RoomState = structuredClone(base);
      state.messages[0]!.text = `@alpha cycle-${i}`;
      fs.writeFileSync(roomsJsonPath, JSON.stringify(state), 'utf8');

      // Cutover IN -> takes pre-sqlite-cutover backup & writes schemaVersion: 3 sentinel
      const storage = new SqliteRoomStorage({ dataDir, now: nextNow });
      const loaded = storage.load();
      expect(loaded.unavailable).toBeUndefined();

      // Export OUT -> takes pre-export backup & atomically writes verified rooms.json
      const exported = exportSqliteRoomsToJson(dataDir, { now: nextNow });
      expect(exported.verifiedEquivalent).toBe(true);
      expect(exported.backupPath).toBeTruthy();
      expect(fs.existsSync(exported.backupPath!)).toBe(true);
    }

    const entries = fs.readdirSync(roomsDir);
    const cutoverBackups = entries.filter((n) => n.startsWith('rooms.json.pre-sqlite-cutover.') && n.endsWith('.bak'));
    const exportBackups = entries.filter((n) => n.startsWith('rooms.json.pre-export.') && n.endsWith('.bak'));
    const tempLeftovers = entries.filter((n) => n.includes('.tmp-'));

    expect(cutoverBackups.length).toBeGreaterThanOrEqual(1);
    expect(cutoverBackups.length).toBeLessThanOrEqual(3);
    expect(exportBackups.length).toBeGreaterThanOrEqual(1);
    expect(exportBackups.length).toBeLessThanOrEqual(3);
    expect(tempLeftovers).toEqual([]);
  });

  it('6. refuses incompatible older writers (incl. predecessor 7918636f reads: 5) via minReader=6 + user_version=6 + schemaVersion=3 sentinel while keeping OFF-mode rooms at minReader=1 + user_version=4, and fails closed on external WRITER_LOCKED', async () => {
    // 0. Verify OFF-mode shadow DB keeps schema.json minReader: 1, ignoredByOlder: true and PRAGMA user_version = 4
    const offDir = makeTmpDir('lattice-s4-off-compat-');
    const offDb = LatticeDb.open(offDir);
    const offMarker = readLatticeSchemaMarker(offDir);
    expect(offMarker).toMatchObject({
      store: 'lattice',
      version: LATTICE_SCHEMA_VERSION,
      minReader: 1,
      ignoredByOlder: true,
    });
    const offUserVersion = Number((offDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    expect(offUserVersion).toBe(4);
    offDb.close();

    const dataDir = makeTmpDir('lattice-s4-compat-lock-');
    const rich = buildRichRoomState(dataDir);
    const storage = new SqliteRoomStorage({ dataDir });
    storage.save(rich);

    // 1. Verify lattice/schema.json has minReader: 6, ignoredByOlder: false, sqliteOnlyFeatures: ['rooms_sqlite']
    //    AND SQLite PRAGMA user_version is raised to 6
    const marker = readLatticeSchemaMarker(dataDir);
    expect(marker).toMatchObject({
      store: 'lattice',
      version: LATTICE_SCHEMA_VERSION,
      minReader: LATTICE_AUTHORITY_MIN_READER,
      ignoredByOlder: false,
    });
    expect(LATTICE_AUTHORITY_MIN_READER).toBe(6);
    expect(LATTICE_SCHEMA_VERSION).toBe(7);
    expect(marker?.sqliteOnlyFeatures).toContain('rooms_sqlite');
    const cutoverDb = LatticeDb.open(dataDir, { readOnly: true });
    const cutoverUserVersion = Number((cutoverDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    expect(cutoverUserVersion).toBe(6);
    cutoverDb.close();

    // 2. Verify build-identity rollbackCompat refuses v1 (no manifest / no lattice entry), older v2 (reads: 4),
    //    AND predecessor 7918636f (reads: 5), while allowing compatible v2 (reads: 6) and OFF-mode shadow DB for reads: 5
    const buildIdentityUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'build-identity.mjs')).href;
    const buildIdentity = await import(buildIdentityUrl) as {
      readSchemaStates: (dir: string) => unknown[];
      rollbackCompat: (states: unknown[], target?: { dataSchemas?: Record<string, { reads: number }> }) => { ok: boolean; problems: string[]; fine: string[] };
    };
    const offStates = buildIdentity.readSchemaStates(offDir);
    expect(buildIdentity.rollbackCompat(offStates, { dataSchemas: { lattice: { reads: 5 } } }).ok).toBe(true);

    const states = buildIdentity.readSchemaStates(dataDir);
    const noManifest = buildIdentity.rollbackCompat(states, undefined);
    expect(noManifest.ok).toBe(false);
    expect(noManifest.problems.join(' ')).toMatch(/rooms_sqlite/);

    const v1Target = buildIdentity.rollbackCompat(states, { dataSchemas: { rooms: { reads: 2 } } });
    expect(v1Target.ok).toBe(false);
    expect(v1Target.problems.join(' ')).toMatch(/reader 6 or later/);

    const olderV2Target = buildIdentity.rollbackCompat(states, { dataSchemas: { lattice: { reads: 4 } } });
    expect(olderV2Target.ok).toBe(false);
    expect(olderV2Target.problems.join(' ')).toMatch(/needs a reader of 6 or later/);

    const predecessorV2Target = buildIdentity.rollbackCompat(states, { dataSchemas: { lattice: { reads: 5 } } });
    expect(predecessorV2Target.ok).toBe(false);
    expect(predecessorV2Target.problems.join(' ')).toMatch(/needs a reader of 6 or later/);

    const compatV2Target = buildIdentity.rollbackCompat(states, { dataSchemas: { lattice: { reads: 6 } } });
    expect(compatV2Target.ok).toBe(true);

    // 3. External writer lock held outside LatticePersistenceOwner -> startup/open/export fail closed with WRITER_LOCKED
    const externalDb = LatticeDb.open(dataDir);
    cleanups.push(() => externalDb.close());

    await expect(LatticePersistenceOwner.open(dataDir)).rejects.toThrow(/WRITER_LOCKED|writer lock/i);
    const blockedLoad = new SqliteRoomStorage({ dataDir }).load();
    expect(blockedLoad.unavailable).toMatch(/read-only|could not be read/i);
    expect(() => exportSqliteRoomsToJson(dataDir)).toThrow(/WRITER_LOCKED|writer lock/i);
    externalDb.close();
  });

  it('7. preserves roomsCompare comparator across RoomService.reloadAfterSqliteExport() and keeps running comparisons cleanly', async () => {
    const root = makeTmpDir('lattice-s4-compare-reload-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    // Step 1: Cut over to SQLite and seed a room + message
    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, roomsCompare: false, shadowDb: true, port: 49413 });
    await hSql.ctx.nativeHosts!.start();
    const created = hSql.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Compare Reload Room',
      claudeSessionId: hSql.cs.id,
      codexSessionId: hSql.xs.id,
    });
    const roomId = created.room.id;
    hSql.ctx.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'seeded in sqlite', quiet: true });
    await hSql.stop();

    // Step 2: Re-open with roomsSqlite OFF + roomsCompare ON (matching v2 default-ON roomsCompare) -> refused-rollback
    const hOff = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, roomsCompare: true, shadowDb: true, port: 49414 });
    expect(hOff.ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
    expect(hOff.ctx.rooms.getCompareSummary()).toMatchObject({
      enabled: true,
      comparisonsRun: 0,
      diffsFound: 0,
      dropped: 0,
    });

    // Step 3: Export via POST /api/rooms/export-sqlite (triggers RoomService.reloadAfterSqliteExport())
    const exportRes = await hOff.app.request(`${hOff.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hOff.pageHeaders(),
    });
    expect(exportRes.status).toBe(200);
    const exportJson = await exportRes.json() as any;
    expect(exportJson.ok).toBe(true);
    expect(exportJson.reloaded).toBe(true);
    expect(hOff.ctx.rooms.readOnlyReason).toBeUndefined();
    expect(hOff.ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
    expect(hOff.ctx.rooms.getCompareSummary().enabled).toBe(true);

    // Step 4: Send messages on the reloaded RoomService and prove comparator stays active and records clean comparisons
    hOff.ctx.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'quiet after reload', quiet: true });
    hOff.ctx.rooms.send(roomId, { idempotencyKey: randomUUID(), text: '@claude addressed after reload', quiet: true });

    await waitFor(() => hOff.ctx.rooms.getCompareSummary().comparisonsRun >= 2, 5_000);
    const summary = hOff.ctx.rooms.getCompareSummary();
    expect(summary.enabled).toBe(true);
    expect(summary.comparisonsRun).toBeGreaterThanOrEqual(2);
    expect(summary.diffsFound).toBe(0);
    expect(summary.dropped).toBe(0);
    expect(summary.recentDiffs).toEqual([]);
    expect(hOff.ctx.rooms.compareStats()?.matchedCount).toBeGreaterThanOrEqual(2);
    expect(hOff.ctx.rooms.compareStats()?.diffCount).toBe(0);
    expect(hOff.ctx.rooms.compareStats()?.errorCount).toBe(0);

    await hOff.stop();
  }, 30_000);

  it('8. Aura Section 36 A3: refuses POST /api/rooms/export-sqlite while actively running in SQLite mode (409 CONFLICT, retains authority, leaves rooms.json untouched), refuses offline export while writer locked, and succeeds after restart into refused-rollback', async () => {
    const root = makeTmpDir('lattice-s4-a3-writer-boundary-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    // Step 1: Start app with SQLite rooms authority actively enabled and commit state
    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true, port: 49415 });
    await hSql.ctx.nativeHosts!.start();
    const created = hSql.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'A3 Writer Boundary Room',
      claudeSessionId: hSql.cs.id,
      codexSessionId: hSql.xs.id,
    });
    const roomId = created.room.id;
    hSql.ctx.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'authoritative sqlite turn', quiet: true });

    const roomsJsonPath = path.join(dataDir, 'rooms', 'rooms.json');
    const sentinelBefore = fs.readFileSync(roomsJsonPath, 'utf8');
    expect(JSON.parse(sentinelBefore)).toMatchObject({ sqliteAuthoritative: true, schemaVersion: 3 });

    // Status endpoints report authoritativeStore: 'sqlite' and canExport: false while live SQLite writer is active
    const statusLiveRes = await hSql.app.request(`${hSql.origin}/api/rooms/storage-status`, {
      headers: { cookie: hSql.pageHeaders().cookie },
    });
    expect(statusLiveRes.status).toBe(200);
    const statusLiveJson = await statusLiveRes.json() as any;
    expect(statusLiveJson.readOnly).toBeNull();
    expect(statusLiveJson.storage).toMatchObject({
      backend: 'sqlite',
      authoritativeStore: 'sqlite',
      canExport: false,
      canExportSqlite: false,
    });

    // POST /api/rooms/export-sqlite while actively running SQLite MUST refuse with 409 CONFLICT
    const liveExportRes = await hSql.app.request(`${hSql.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hSql.pageHeaders(),
    });
    expect(liveExportRes.status).toBe(409);
    const liveExportJson = await liveExportRes.json() as any;
    expect(liveExportJson.code).toBe('CONFLICT');
    expect(liveExportJson.error).toMatch(/SQLite authority enabled/i);
    expect(liveExportJson.error).toMatch(/LATTICE_NATIVE_ROOMS_SQLITE=off/i);

    // SQLite authority is retained and rooms.json sentinel is byte-for-byte untouched
    expect(hSql.ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(sentinelBefore);

    // Offline export call without passed db MUST acquire exclusive writer lock and fail closed with WRITER_LOCKED
    expect(() => exportSqliteRoomsToJson(dataDir)).toThrow(/WRITER_LOCKED|writer lock/i);
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(sentinelBefore);

    // Live SQLite room stays writable
    hSql.ctx.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'still writable in sqlite', quiet: true });
    await hSql.stop();

    // Step 2: Restart with roomsSqlite: false -> enters guarded refused-rollback mode (canExport: true)
    const hRollback = makeAppHarness({ dataDir, projectDir, roomsSqlite: false, shadowDb: true, port: 49416 });
    await hRollback.ctx.nativeHosts!.start();
    const listRollbackRes = await hRollback.app.request(`${hRollback.origin}/api/rooms`, {
      headers: { cookie: hRollback.pageHeaders().cookie },
    });
    expect(listRollbackRes.status).toBe(200);
    const listRollbackJson = await listRollbackRes.json() as any;
    expect(listRollbackJson.readOnly).toMatch(/SQLite/i);
    expect(listRollbackJson.storage).toMatchObject({
      backend: 'json',
      authoritativeStore: 'refused-rollback',
      canExport: true,
      canExportSqlite: true,
    });

    // POST /api/rooms/export-sqlite in refused-rollback mode succeeds, reloads cleanly, and restores writable JSON rooms
    const rollbackExportRes = await hRollback.app.request(`${hRollback.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hRollback.pageHeaders(),
    });
    expect(rollbackExportRes.status).toBe(200);
    const rollbackExportJson = await rollbackExportRes.json() as any;
    expect(rollbackExportJson.ok).toBe(true);
    expect(rollbackExportJson.reloaded).toBe(true);
    expect(rollbackExportJson.readOnly).toBeNull();
    expect(rollbackExportJson.storage).toMatchObject({
      backend: 'json',
      authoritativeStore: 'legacy-json',
      canExport: false,
      canExportSqlite: false,
    });
    expect(rollbackExportJson.export).toMatchObject({
      verifiedEquivalent: true,
      roomsCount: 1,
      messagesCount: 2,
    });

    hRollback.ctx.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'writable after rollback export', quiet: true });
    expect(hRollback.ctx.rooms.snapshot(roomId).messages.map((m) => m.text)).toEqual([
      'authoritative sqlite turn',
      'still writable in sqlite',
      'writable after rollback export',
    ]);
    await hRollback.stop();
  }, 30_000);

  it('9. BA-R2-1 cutover safety: injected sentinel write failure fails closed, never commits SQLite authority, preserves rooms.json, and interrupted transition blocks reopen', async () => {
    const root = makeTmpDir('lattice-s4-cutover-fault-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    fs.mkdirSync(path.join(dataDir, 'rooms'), { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const rich = buildRichRoomState(projectDir);
    const roomsJsonPath = path.join(dataDir, 'rooms', 'rooms.json');
    const originalBytes = JSON.stringify(rich);
    fs.writeFileSync(roomsJsonPath, originalBytes, 'utf8');

    // Case A: Cutover from legacy rooms.json with injected fault that mutates rooms.json before throwing
    const faultyStorage = new SqliteRoomStorage({
      dataDir,
      onBeforeSentinelWrite: (targetPath: string) => {
        fs.writeFileSync(targetPath, '{"partial":"corrupted-during-fence"}', 'utf8');
        throw new Error('injected sentinel write failure');
      },
    });
    const failedLoad = faultyStorage.load();
    expect(failedLoad.unavailable).toMatch(/sentinel|fence|cutover|injected sentinel write failure/i);

    // rooms.json MUST be restored byte-for-byte from pre-cutover snapshot (zero split-brain / zero corruption)
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(originalBytes);

    // SQLite authority MUST NOT be committed in DB or sqlite-authority.json
    const authMarkerPath = path.join(dataDir, 'rooms', 'sqlite-authority.json');
    if (fs.existsSync(authMarkerPath)) {
      expect(JSON.parse(fs.readFileSync(authMarkerPath, 'utf8')).authoritative).toBe(false);
    }
    const dbCheck = LatticeDb.open(dataDir, { readOnly: true });
    try {
      const authRow = dbCheck.rawDb
        .prepare("SELECT value FROM metadata WHERE key = 'rooms_sqlite_authoritative'")
        .get() as { value?: string } | undefined;
      expect(authRow?.value).not.toBe('1');
    } finally {
      dbCheck.close();
    }

    // Transition record cleaned up after verified rollback; JSON mode remains the sole healthy writable authority
    const transitionPath = path.join(dataDir, 'lattice', 'rooms-cutover-transition.json');
    expect(fs.existsSync(transitionPath)).toBe(false);
    const jsonLoaded = new JsonRoomStorage(dataDir).load();
    expect(jsonLoaded.unavailable).toBeUndefined();
    expect(jsonLoaded.state.rooms).toHaveLength(1);

    // Case B: Direct save() on fresh SQLite folder with injected sentinel write failure throws fail-closed and leaves zero SQLite authority
    const freshDir = makeTmpDir('lattice-s4-fresh-cutover-fault-');
    const freshFaulty = new SqliteRoomStorage({
      dataDir: freshDir,
      onBeforeSentinelWrite: () => {
        throw new Error('injected fresh sentinel fault');
      },
    });
    expect(() => freshFaulty.save(rich)).toThrow(/sentinel|fence|cutover|injected fresh sentinel fault/i);
    expect(fs.existsSync(path.join(freshDir, 'rooms', 'rooms.json'))).toBe(false);
    const freshDb = LatticeDb.open(freshDir, { readOnly: true });
    try {
      const authRow = freshDb.rawDb
        .prepare("SELECT value FROM metadata WHERE key = 'rooms_sqlite_authoritative'")
        .get() as { value?: string } | undefined;
      expect(authRow?.value).not.toBe('1');
    } finally {
      freshDb.close();
    }

    // Case C: Interrupted mid-transition crash (durable transition record left in fencing state) fails closed on BOTH ON and OFF reopen
    fs.mkdirSync(path.dirname(transitionPath), { recursive: true });
    fs.writeFileSync(
      transitionPath,
      JSON.stringify({ version: 1, state: 'fencing', startedAt: '2026-12-07T00:00:00.000Z' }, null, 2),
      'utf8',
    );
    const onInterrupted = new SqliteRoomStorage({ dataDir }).load();
    expect(onInterrupted.unavailable).toMatch(/transition|cutover/i);
    const offInterrupted = new JsonRoomStorage(dataDir).load();
    expect(offInterrupted.unavailable).toMatch(/transition|cutover/i);
  });

  it('10. O-1 restart safety: missing or replaced pre-cutover SQLite DB after cutover fails closed (unavailable) and never silently reseeds', async () => {
    // Subcase A: Deleted/missing lattice.sqlite after cutover
    const rootA = makeTmpDir('lattice-s4-o1-missing-db-');
    const dataDirA = path.join(rootA, 'data');
    const projectDirA = path.join(rootA, 'project');

    const hSqlA = makeAppHarness({ dataDir: dataDirA, projectDir: projectDirA, roomsSqlite: true, shadowDb: true, port: 49421 });
    await hSqlA.ctx.nativeHosts!.start();
    const roomA = hSqlA.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Missing DB Room',
      claudeSessionId: hSqlA.cs.id,
      codexSessionId: hSqlA.xs.id,
    });
    hSqlA.ctx.rooms.send(roomA.room.id, { idempotencyKey: randomUUID(), text: 'authoritative-only-msg', quiet: true });
    await hSqlA.stop();

    // Verify sentinelSha256 was recorded in authority marker
    const markerPathA = path.join(dataDirA, 'rooms', 'sqlite-authority.json');
    const markerA = JSON.parse(fs.readFileSync(markerPathA, 'utf8'));
    expect(markerA.authoritative).toBe(true);
    expect(typeof markerA.sentinelSha256).toBe('string');
    expect(markerA.sentinelSha256.length).toBe(64);

    // Delete lattice.sqlite (+ WAL/SHM) after cutover
    const dbPathA = path.join(dataDirA, 'lattice', 'lattice.sqlite');
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(`${dbPathA}${suffix}`, { force: true });
    }

    const storageMissing = new SqliteRoomStorage({ dataDir: dataDirA });
    const loadedMissing = storageMissing.load();
    expect(loadedMissing.unavailable).toMatch(/missing|uninitialized|non-authoritative|replaced/i);
    expect(loadedMissing.state.rooms).toEqual([]);
    expect(() => storageMissing.save(buildRichRoomState(projectDirA))).toThrow(/missing|uninitialized|non-authoritative|replaced/i);

    // Subcase B: Replaced pre-cutover shadow-only DB (contains stale room_shadow_meta rows, non-authoritative)
    const rootB = makeTmpDir('lattice-s4-o1-replaced-db-');
    const dataDirB = path.join(rootB, 'data');
    const projectDirB = path.join(rootB, 'project');
    fs.mkdirSync(path.join(dataDirB, 'rooms'), { recursive: true });
    fs.mkdirSync(projectDirB, { recursive: true });
    const preCutoverRich = buildRichRoomState(projectDirB);
    fs.writeFileSync(path.join(dataDirB, 'rooms', 'rooms.json'), JSON.stringify(preCutoverRich), 'utf8');

    // Create a pre-cutover shadow-only DB snapshot
    const hShadowB = makeAppHarness({ dataDir: dataDirB, projectDir: projectDirB, roomsSqlite: false, shadowDb: true, port: 49422 });
    await hShadowB.ctx.nativeHosts!.start();
    hShadowB.ctx.nativeHosts!.persistence!.mirrorRooms(buildRoomShadowSnapshot(hShadowB.ctx.rooms.shadowSnapshot()));
    await hShadowB.stop();
    const dbPathB = path.join(dataDirB, 'lattice', 'lattice.sqlite');
    const preCutoverDbCopy = path.join(rootB, 'pre-cutover-lattice.sqlite');
    fs.copyFileSync(dbPathB, preCutoverDbCopy);

    // Now cut over to SQLite and commit new authoritative state
    const hSqlB = makeAppHarness({ dataDir: dataDirB, projectDir: projectDirB, roomsSqlite: true, shadowDb: true, port: 49423 });
    await hSqlB.ctx.nativeHosts!.start();
    hSqlB.ctx.rooms.send(preCutoverRich.rooms[0]!.id, { idempotencyKey: randomUUID(), text: 'post-cutover-sqlite-work', quiet: true });
    await hSqlB.stop();

    // Replace lattice.sqlite with the pre-cutover shadow-only copy
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(`${dbPathB}${suffix}`, { force: true });
    }
    fs.copyFileSync(preCutoverDbCopy, dbPathB);

    const hReopenB = makeAppHarness({ dataDir: dataDirB, projectDir: projectDirB, roomsSqlite: true, shadowDb: true, port: 49424 });
    expect(hReopenB.ctx.rooms.readOnlyReason).toMatch(/uninitialized|non-authoritative|replaced|missing/i);
    expect(hReopenB.ctx.rooms.list()).toEqual([]);
    expect(() => hReopenB.ctx.rooms.send(preCutoverRich.rooms[0]!.id, { idempotencyKey: randomUUID(), text: 'must refuse', quiet: true })).toThrow(/uninitialized|non-authoritative|replaced|missing/i);
    await hReopenB.stop();

    // Subcase C: Pre-cutover DB + stale legacy rooms.json restored while sqlite-authority.json still says authoritative: true -> MUST NOT silently reseed!
    fs.writeFileSync(path.join(dataDirB, 'rooms', 'rooms.json'), JSON.stringify(preCutoverRich), 'utf8');
    const loadedStaleReseed = new SqliteRoomStorage({ dataDir: dataDirB }).load();
    expect(loadedStaleReseed.unavailable).toMatch(/uninitialized|non-authoritative|replaced|missing/i);
    expect(loadedStaleReseed.state.rooms).toEqual([]);
  }, 30_000);

  it('11. BA-R2-1 ON reopen verification: missing sentinel, non-sentinel rooms.json, or missing/disagreeing sqlite-authority.json refuses writes fail-closed', async () => {
    const root = makeTmpDir('lattice-s4-missing-sentinel-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true, port: 49425 });
    await hSql.ctx.nativeHosts!.start();
    const created = hSql.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Fence Check Room',
      claudeSessionId: hSql.cs.id,
      codexSessionId: hSql.xs.id,
    });
    hSql.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'committed-before-tamper', quiet: true });
    await hSql.stop();

    const roomsJsonPath = path.join(dataDir, 'rooms', 'rooms.json');
    const authorityPath = path.join(dataDir, 'rooms', 'sqlite-authority.json');
    const validSentinelBytes = fs.readFileSync(roomsJsonPath);
    const validAuthorityBytes = fs.readFileSync(authorityPath);

    // Case A: rooms.json sentinel deleted before ON reopen -> fail-closed read-only
    fs.rmSync(roomsJsonPath, { force: true });
    const hMissingSentinel = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true, port: 49426 });
    expect(hMissingSentinel.ctx.rooms.readOnlyReason).toMatch(/sentinel|fence/i);
    expect(() => hMissingSentinel.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'blocked write', quiet: true })).toThrow(/sentinel|fence/i);
    await hMissingSentinel.stop();

    // Case B: rooms.json replaced with unfenced schema-2 legacy JSON -> fail-closed read-only
    fs.writeFileSync(roomsJsonPath, JSON.stringify(buildRichRoomState(projectDir)), 'utf8');
    const hNonSentinel = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true, port: 49427 });
    expect(hNonSentinel.ctx.rooms.readOnlyReason).toMatch(/sentinel|fence/i);
    expect(() => hNonSentinel.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'blocked write', quiet: true })).toThrow(/sentinel|fence/i);
    await hNonSentinel.stop();

    // Case C: rooms/sqlite-authority.json deleted while SQLite says authoritative -> fail-closed read-only
    fs.writeFileSync(roomsJsonPath, validSentinelBytes);
    fs.rmSync(authorityPath, { force: true });
    const hMissingAuth = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true, port: 49428 });
    expect(hMissingAuth.ctx.rooms.readOnlyReason).toMatch(/authority|sqlite-authority\.json/i);
    expect(() => hMissingAuth.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'blocked write', quiet: true })).toThrow(/authority|sqlite-authority\.json/i);
    await hMissingAuth.stop();

    // Restore both valid sentinel + valid authority marker -> ON reopen succeeds cleanly again
    fs.writeFileSync(authorityPath, validAuthorityBytes);
    const hRestored = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true, port: 49429 });
    expect(hRestored.ctx.rooms.readOnlyReason).toBeUndefined();
    expect(hRestored.ctx.rooms.snapshot(created.room.id).messages.map((m) => m.text)).toEqual(['committed-before-tamper']);
    await hRestored.stop();
  }, 30_000);

  it('12. O-5 export safety: tampered non-sentinel or SHA-mismatched rooms.json refuses export with CONFLICT leaving rooms.json untouched', async () => {
    const root = makeTmpDir('lattice-s4-o5-tamper-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true, port: 49430 });
    await hSql.ctx.nativeHosts!.start();
    const created = hSql.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'O-5 Export Guard Room',
      claudeSessionId: hSql.cs.id,
      codexSessionId: hSql.xs.id,
    });
    hSql.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'sqlite-turn', quiet: true });
    await hSql.stop();

    const roomsJsonPath = path.join(dataDir, 'rooms', 'rooms.json');
    const originalSentinel = fs.readFileSync(roomsJsonPath, 'utf8');

    // Case A: Non-sentinel legacy rooms.json written externally -> MUST refuse CONFLICT and leave file byte-for-byte untouched
    const tamperedLegacy = JSON.stringify(buildRichRoomState(projectDir));
    fs.writeFileSync(roomsJsonPath, tamperedLegacy, 'utf8');
    let errA: (Error & { code?: string }) | undefined;
    try {
      exportSqliteRoomsToJson(dataDir);
    } catch (err) {
      errA = err as Error & { code?: string };
    }
    expect(errA).toBeDefined();
    expect(errA?.code).toBe('CONFLICT');
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(tamperedLegacy);

    // Case B: Different sentinel JSON (wrong SHA-256 vs marker.sentinelSha256) -> MUST refuse CONFLICT and leave file untouched
    const tamperedSentinel = JSON.stringify({
      schemaVersion: 3,
      sqliteAuthoritative: true,
      notice: 'externally altered sentinel',
    });
    fs.writeFileSync(roomsJsonPath, tamperedSentinel, 'utf8');
    let errB: (Error & { code?: string }) | undefined;
    try {
      exportSqliteRoomsToJson(dataDir);
    } catch (err) {
      errB = err as Error & { code?: string };
    }
    expect(errB).toBeDefined();
    expect(errB?.code).toBe('CONFLICT');
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(tamperedSentinel);

    // Restoring exact original sentinel allows export to succeed cleanly
    fs.writeFileSync(roomsJsonPath, originalSentinel, 'utf8');
    const okExport = exportSqliteRoomsToJson(dataDir);
    expect(okExport.verifiedEquivalent).toBe(true);
  }, 30_000);

  it('13. O-6 / O-9 export safety: injected post-write verification failure restores sentinel rooms.json from backup and retains SQLite authority', async () => {
    const root = makeTmpDir('lattice-s4-o6-o9-export-fault-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true, port: 49431 });
    await hSql.ctx.nativeHosts!.start();
    const created = hSql.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'O-6/O-9 Post-Write Fault Room',
      claudeSessionId: hSql.cs.id,
      codexSessionId: hSql.xs.id,
    });
    hSql.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'must-survive-failed-export', quiet: true });
    await hSql.stop();

    const roomsDir = path.join(dataDir, 'rooms');
    const roomsJsonPath = path.join(roomsDir, 'rooms.json');
    const authorityPath = path.join(roomsDir, 'sqlite-authority.json');
    const sentinelBefore = fs.readFileSync(roomsJsonPath, 'utf8');
    expect(JSON.parse(sentinelBefore)).toMatchObject({ schemaVersion: 3, sqliteAuthoritative: true });

    // Inject post-write disk corruption after rooms.json is replaced
    let err: (Error & { code?: string }) | undefined;
    try {
      exportSqliteRoomsToJson(dataDir, {
        onAfterTargetWrite: (targetPath: string) => {
          fs.writeFileSync(targetPath, '{"corruptedAfterWrite":true}', 'utf8');
        },
      });
    } catch (e) {
      err = e as Error & { code?: string };
    }
    expect(err).toBeDefined();
    expect(err?.code).toBe('EXPORT_VERIFICATION_FAILED');

    // rooms.json MUST be atomically restored back to the exact pre-export sentinel
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(sentinelBefore);
    // Staging temp file MUST be cleaned up
    expect(fs.existsSync(path.join(roomsDir, 'rooms.json.export-verify.tmp'))).toBe(false);
    // SQLite authority MUST remain intact in both DB and sqlite-authority.json
    expect(JSON.parse(fs.readFileSync(authorityPath, 'utf8')).authoritative).toBe(true);
    const roDb = LatticeDb.open(dataDir, { readOnly: true });
    try {
      const authRow = roDb.rawDb
        .prepare("SELECT value FROM metadata WHERE key = 'rooms_sqlite_authoritative'")
        .get() as { value?: string } | undefined;
      expect(authRow?.value).toBe('1');
    } finally {
      roDb.close();
    }

    // Subsequent clean export succeeds cleanly
    const cleanExport = exportSqliteRoomsToJson(dataDir);
    expect(cleanExport.verifiedEquivalent).toBe(true);
    expect(cleanExport.roomsCount).toBe(1);
    expect(cleanExport.messagesCount).toBe(1);
  }, 30_000);

  it('14. P-2 crash before sentinel write: recovers cleanly to writable JSON (OFF & direct) and completes cleanly on ON reopen, idempotent on second run', () => {
    // Subcase A: Crash before sentinel write -> OFF startup recovers cleanly to writable JSON & restores compat floor, idempotent on second run
    const dataDirOff = makeTmpDir('lattice-s4-p2-crash1-off-');
    const roomsDirOff = path.join(dataDirOff, 'rooms');
    fs.mkdirSync(roomsDirOff, { recursive: true });
    const rich = buildRichRoomState(dataDirOff);
    const roomsJsonOff = path.join(roomsDirOff, 'rooms.json');
    const originalBytes = JSON.stringify(rich);
    fs.writeFileSync(roomsJsonOff, originalBytes, 'utf8');

    const crashBeforeSentinel = new SqliteRoomStorage({
      dataDir: dataDirOff,
      onBeforeSentinelWrite: () => {
        throw Object.assign(new Error('simulated crash before sentinel write'), { code: 'SIMULATED_CRASH' });
      },
    });
    const crashedLoad = crashBeforeSentinel.load();
    expect(crashedLoad.unavailable).toMatch(/interrupted|transition|cutover|crash/i);

    const transitionOff = path.join(dataDirOff, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE);
    expect(fs.existsSync(transitionOff)).toBe(true);
    const transitionRecord = JSON.parse(fs.readFileSync(transitionOff, 'utf8'));
    expect(transitionRecord.state).toBe('fencing');
    expect(typeof transitionRecord.cutoverId).toBe('string');
    expect(transitionRecord.hadPreCutoverFile).toBe(true);
    expect(transitionRecord.priorUserVersion).toBe(4);
    expect(readLatticeSchemaMarker(dataDirOff)?.minReader).toBe(6);

    // OFF startup recovers cleanly to writable JSON & restores pre-cutover compatibility floor
    const jsonStorageOff = new JsonRoomStorage(dataDirOff);
    const offRecovered = jsonStorageOff.load();
    expect(offRecovered.unavailable).toBeUndefined();
    expect(offRecovered.state.rooms).toHaveLength(1);
    expect(jsonStorageOff.authoritySummary().authoritativeStore).toBe('legacy-json');
    expect(fs.existsSync(transitionOff)).toBe(false);
    expect(fs.readFileSync(roomsJsonOff, 'utf8')).toBe(originalBytes);
    expect(readLatticeSchemaMarker(dataDirOff)).toMatchObject({ minReader: 1, ignoredByOlder: true });

    const roDbOff = LatticeDb.open(dataDirOff, { readOnly: true });
    try {
      const uv = Number((roDbOff.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      expect(uv).toBe(4);
    } finally {
      roDbOff.close();
    }

    // Writable JSON works and second load + direct recovery call are idempotent
    const updatedState: RoomState = structuredClone(offRecovered.state);
    updatedState.rooms[0]!.title = 'Writable After Crash 1 Recovery';
    jsonStorageOff.save(updatedState);
    const offSecondLoad = new JsonRoomStorage(dataDirOff).load();
    expect(offSecondLoad.unavailable).toBeUndefined();
    expect(offSecondLoad.state.rooms[0]!.title).toBe('Writable After Crash 1 Recovery');

    const dbIdem = LatticeDb.open(dataDirOff);
    try {
      expect(recoverInterruptedRoomsCutover(dataDirOff, dbIdem)).toEqual({ outcome: 'none' });
    } finally {
      dbIdem.close();
    }

    // Subcase B: Crash before sentinel write -> ON startup recovers cleanly from transition & completes cutover with rooms intact, idempotent on second run
    const dataDirOn = makeTmpDir('lattice-s4-p2-crash1-on-');
    const roomsDirOn = path.join(dataDirOn, 'rooms');
    fs.mkdirSync(roomsDirOn, { recursive: true });
    const roomsJsonOn = path.join(roomsDirOn, 'rooms.json');
    fs.writeFileSync(roomsJsonOn, JSON.stringify(buildRichRoomState(dataDirOn)), 'utf8');

    const crashedOn = new SqliteRoomStorage({
      dataDir: dataDirOn,
      onBeforeSentinelWrite: () => {
        throw Object.assign(new Error('simulated crash before sentinel write (ON)'), { code: 'SIMULATED_CRASH' });
      },
    }).load();
    expect(crashedOn.unavailable).toBeTruthy();
    expect(fs.existsSync(path.join(dataDirOn, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(true);

    const onRecovered1 = new SqliteRoomStorage({ dataDir: dataDirOn }).load();
    expect(onRecovered1.unavailable).toBeUndefined();
    expect(onRecovered1.state.rooms).toHaveLength(1);
    expect(fs.existsSync(path.join(dataDirOn, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(false);

    const onRecovered2 = new SqliteRoomStorage({ dataDir: dataDirOn }).load();
    expect(onRecovered2.unavailable).toBeUndefined();
    expect(onRecovered2.state.rooms).toHaveLength(1);
  });

  it('15. P-2 crash after sentinel write / before DB commit: recovers cleanly to writable JSON, restores pre-cutover compatibility floor, preserves minReader=6 when agents_sqlite is active, and is idempotent', () => {
    // Subcase A: No agents_sqlite active -> OFF recovery restores rooms.json + minReader=1 + user_version=4, idempotent on second run
    const dataDir = makeTmpDir('lattice-s4-p2-crash2-');
    const roomsDir = path.join(dataDir, 'rooms');
    fs.mkdirSync(roomsDir, { recursive: true });
    const rich = buildRichRoomState(dataDir);
    const roomsJsonPath = path.join(roomsDir, 'rooms.json');
    const originalBytes = JSON.stringify(rich);
    fs.writeFileSync(roomsJsonPath, originalBytes, 'utf8');

    const crashed = new SqliteRoomStorage({
      dataDir,
      onAfterSentinelBeforeDbCommit: () => {
        throw new Error('simulated crash after sentinel write before DB commit');
      },
    }).load();
    expect(crashed.unavailable).toBeTruthy();

    // Immediately after crash: sentinel is on disk, transition journal is in 'fenced' state, minReader=6, user_version=6, DB NOT authoritative
    const transitionPath = path.join(dataDir, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE);
    expect(fs.existsSync(transitionPath)).toBe(true);
    const rec = JSON.parse(fs.readFileSync(transitionPath, 'utf8'));
    expect(rec.state).toBe('fenced');
    expect(typeof rec.sentinelSha256).toBe('string');
    expect(JSON.parse(fs.readFileSync(roomsJsonPath, 'utf8'))).toMatchObject({
      schemaVersion: 3,
      sqliteAuthoritative: true,
      cutoverId: rec.cutoverId,
    });
    expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(6);

    // Run direct recovery once -> 'undone' + compatibilityRestored=true, then second run -> 'none' (idempotent)
    const db = LatticeDb.open(dataDir);
    try {
      const first = recoverInterruptedRoomsCutover(dataDir, db);
      expect(first).toMatchObject({
        outcome: 'undone',
        cutoverId: rec.cutoverId,
        compatibilityRestored: true,
        retainedMinReader: 1,
      });
      const second = recoverInterruptedRoomsCutover(dataDir, db);
      expect(second).toEqual({ outcome: 'none' });
      const uv = Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      expect(uv).toBe(4);
      const authRow = db.rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(META_ROOMS_SQLITE_AUTHORITATIVE) as { value?: string } | undefined;
      expect(authRow?.value).not.toBe('1');
    } finally {
      db.close();
    }

    expect(fs.existsSync(transitionPath)).toBe(false);
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(originalBytes);
    const restoredMarker = readLatticeSchemaMarker(dataDir);
    expect(restoredMarker).toMatchObject({ minReader: 1, ignoredByOlder: true });
    expect(restoredMarker?.sqliteOnlyFeatures ?? []).not.toContain('rooms_sqlite');

    // OFF startup opens writable JSON cleanly
    const jsonStorage = new JsonRoomStorage(dataDir);
    const jsonLoaded = jsonStorage.load();
    expect(jsonLoaded.unavailable).toBeUndefined();
    expect(jsonLoaded.state.rooms).toHaveLength(1);
    expect(jsonStorage.authoritySummary().authoritativeStore).toBe('legacy-json');

    // Subcase B: agents_sqlite IS active -> crash after sentinel write still restores rooms.json to writable JSON
    //            AND removes 'rooms_sqlite', while PRESERVING minReader=6 and PRAGMA user_version=6 for agents_sqlite!
    const dataDirAgents = makeTmpDir('lattice-s4-p2-crash2-agents-');
    const roomsDirAgents = path.join(dataDirAgents, 'rooms');
    fs.mkdirSync(roomsDirAgents, { recursive: true });
    const richAgents = buildRichRoomState(dataDirAgents);
    const roomsJsonAgents = path.join(roomsDirAgents, 'rooms.json');
    const originalAgentsBytes = JSON.stringify(richAgents);
    fs.writeFileSync(roomsJsonAgents, originalAgentsBytes, 'utf8');

    const setupDb = LatticeDb.open(dataDirAgents);
    try {
      setupDb.markSqliteOnlyFeature('agents_sqlite');
      setupDb.transaction((raw) => {
        raw.prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('agents_sqlite_authoritative', '1')").run();
      });
    } finally {
      setupDb.close();
    }

    const crashedWithAgents = new SqliteRoomStorage({
      dataDir: dataDirAgents,
      onAfterSentinelBeforeDbCommit: () => {
        throw new Error('simulated crash with active agents_sqlite');
      },
    }).load();
    expect(crashedWithAgents.unavailable).toBeTruthy();

    // OFF startup recovers rooms.json cleanly while preserving agents_sqlite minReader=6 & user_version=6
    const jsonAgents = new JsonRoomStorage(dataDirAgents);
    const agentsOffLoaded = jsonAgents.load();
    expect(agentsOffLoaded.unavailable).toBeUndefined();
    expect(agentsOffLoaded.state.rooms).toHaveLength(1);
    expect(fs.readFileSync(roomsJsonAgents, 'utf8')).toBe(originalAgentsBytes);
    expect(fs.existsSync(path.join(dataDirAgents, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(false);

    const retainedMarker = readLatticeSchemaMarker(dataDirAgents);
    expect(retainedMarker).toMatchObject({ minReader: 6, ignoredByOlder: false });
    expect(retainedMarker?.sqliteOnlyFeatures).toContain('agents_sqlite');
    expect(retainedMarker?.sqliteOnlyFeatures).not.toContain('rooms_sqlite');
    const roAgentsDb = LatticeDb.open(dataDirAgents, { readOnly: true });
    try {
      const uv = Number((roAgentsDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      expect(uv).toBe(6);
    } finally {
      roAgentsDb.close();
    }

    // Subcase C: Inline sentinel fault before DB commit in writeInDb also restores pre-cutover compatibility floor
    //            (never stranding minReader=6 when agents_sqlite is not active)
    const dataDirInline = makeTmpDir('lattice-s4-p2-inline-fault-compat-');
    const roomsDirInline = path.join(dataDirInline, 'rooms');
    fs.mkdirSync(roomsDirInline, { recursive: true });
    const roomsJsonInline = path.join(roomsDirInline, 'rooms.json');
    fs.writeFileSync(roomsJsonInline, JSON.stringify(buildRichRoomState(dataDirInline)), 'utf8');
    const inlineFault = new SqliteRoomStorage({
      dataDir: dataDirInline,
      onBeforeSentinelWrite: () => {
        throw new Error('inline sentinel write failure');
      },
    }).load();
    expect(inlineFault.unavailable).toMatch(/inline sentinel write failure/i);
    expect(readLatticeSchemaMarker(dataDirInline)).toMatchObject({ minReader: 1, ignoredByOlder: true });
    expect(readLatticeSchemaMarker(dataDirInline)?.sqliteOnlyFeatures ?? []).not.toContain('rooms_sqlite');
    const roInlineDb = LatticeDb.open(dataDirInline, { readOnly: true });
    try {
      const uv = Number((roInlineDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      expect(uv).toBe(4);
    } finally {
      roInlineDb.close();
    }
  });

  it('16. P-2 crash after DB commit / before journal removal: finishes cleanly (ON opens authoritative SQLite with committed rooms intact; OFF enters normal refused-rollback with working Export)', async () => {
    // Subcase A: ON recovery after post-commit crash finishes syncing sqlite-authority.json, removes journal, and opens authoritative SQLite
    const dataDirOn = makeTmpDir('lattice-s4-p2-crash3-on-');
    const roomsDirOn = path.join(dataDirOn, 'rooms');
    fs.mkdirSync(roomsDirOn, { recursive: true });
    const richOn = buildRichRoomState(dataDirOn);
    fs.writeFileSync(path.join(roomsDirOn, 'rooms.json'), JSON.stringify(richOn), 'utf8');

    const crashedOn = new SqliteRoomStorage({
      dataDir: dataDirOn,
      onAfterDbCommitBeforeJournalRemove: () => {
        throw new Error('simulated crash after DB commit before authority file / journal removal');
      },
    }).load();
    expect(crashedOn.unavailable).toBeTruthy();

    const transitionOn = path.join(dataDirOn, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE);
    const authorityFileOn = path.join(roomsDirOn, 'sqlite-authority.json');
    expect(fs.existsSync(transitionOn)).toBe(true);
    expect(fs.existsSync(authorityFileOn)).toBe(false);

    const reopenedOn = new SqliteRoomStorage({ dataDir: dataDirOn });
    const loadedOn = reopenedOn.load();
    expect(loadedOn.unavailable).toBeUndefined();
    expect(loadedOn.state.rooms).toHaveLength(1);
    expect(loadedOn.state.rooms[0]!.title).toBe('Rich Parity Room');
    expect(fs.existsSync(transitionOn)).toBe(false);
    expect(fs.existsSync(authorityFileOn)).toBe(true);
    expect(JSON.parse(fs.readFileSync(authorityFileOn, 'utf8')).authoritative).toBe(true);

    // Second ON reopen is idempotent and writable
    const reopenedOn2 = new SqliteRoomStorage({ dataDir: dataDirOn }).load();
    expect(reopenedOn2.unavailable).toBeUndefined();
    expect(reopenedOn2.state.rooms).toHaveLength(1);

    // Subcase B: OFF recovery after post-commit crash finishes Case A and enters normal refused-rollback with working POST /api/rooms/export-sqlite!
    const rootOff = makeTmpDir('lattice-s4-p2-crash3-off-');
    const dataDirOff = path.join(rootOff, 'data');
    const projectDirOff = path.join(rootOff, 'project');
    fs.mkdirSync(path.join(dataDirOff, 'rooms'), { recursive: true });
    fs.mkdirSync(projectDirOff, { recursive: true });
    const richOff = buildRichRoomState(projectDirOff);
    fs.writeFileSync(path.join(dataDirOff, 'rooms', 'rooms.json'), JSON.stringify(richOff), 'utf8');

    const crashedOff = new SqliteRoomStorage({
      dataDir: dataDirOff,
      onAfterDbCommitBeforeJournalRemove: () => {
        throw new Error('simulated crash after DB commit (OFF path)');
      },
    }).load();
    expect(crashedOff.unavailable).toBeTruthy();
    const transitionOff = path.join(dataDirOff, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE);
    expect(fs.existsSync(transitionOff)).toBe(true);
    expect(fs.existsSync(path.join(dataDirOff, 'rooms', 'sqlite-authority.json'))).toBe(false);

    const hOff = makeAppHarness({ dataDir: dataDirOff, projectDir: projectDirOff, roomsSqlite: false, shadowDb: true, port: 49435 });
    await hOff.ctx.nativeHosts!.start();
    // Journal cleaned up and sqlite-authority.json synced -> normal refused-rollback with Export UI enabled!
    expect(fs.existsSync(transitionOff)).toBe(false);
    expect(fs.existsSync(path.join(dataDirOff, 'rooms', 'sqlite-authority.json'))).toBe(true);
    expect(hOff.ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
    const statusRes = await hOff.app.request(`${hOff.origin}/api/rooms/storage-status`, {
      headers: { cookie: hOff.pageHeaders().cookie },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json() as any;
    expect(statusJson.storage).toMatchObject({
      authoritativeStore: 'refused-rollback',
      canExport: true,
      canExportSqlite: true,
    });

    // Export succeeds and restores all committed rooms to writable JSON
    const exportRes = await hOff.app.request(`${hOff.origin}/api/rooms/export-sqlite`, {
      method: 'POST',
      headers: hOff.pageHeaders(),
    });
    expect(exportRes.status).toBe(200);
    const exportJson = await exportRes.json() as any;
    expect(exportJson.ok).toBe(true);
    expect(exportJson.export.verifiedEquivalent).toBe(true);
    expect(exportJson.export.roomsCount).toBe(1);
    expect(hOff.ctx.rooms.readOnlyReason).toBeUndefined();
    expect(hOff.ctx.rooms.list()).toHaveLength(1);
    await hOff.stop();
  }, 30_000);

  it('17. P-2 ambiguous/tampered snapshot with lingering transition journal: fails closed unavailable on BOTH ON and OFF and retains journal', () => {
    const dataDir = makeTmpDir('lattice-s4-p2-ambiguous-');
    const roomsDir = path.join(dataDir, 'rooms');
    fs.mkdirSync(roomsDir, { recursive: true });
    const rich = buildRichRoomState(dataDir);
    const roomsJsonPath = path.join(roomsDir, 'rooms.json');
    fs.writeFileSync(roomsJsonPath, JSON.stringify(rich), 'utf8');

    const crashed = new SqliteRoomStorage({
      dataDir,
      onAfterSentinelBeforeDbCommit: () => {
        throw new Error('simulated crash before snapshot tamper');
      },
    }).load();
    expect(crashed.unavailable).toBeTruthy();

    const transitionPath = path.join(dataDir, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE);
    const transitionRecord = JSON.parse(fs.readFileSync(transitionPath, 'utf8'));
    const snapshotPath = transitionRecord.cutoverSnapshotPath as string;
    expect(typeof snapshotPath).toBe('string');
    expect(fs.existsSync(snapshotPath)).toBe(true);

    // Tamper with the pre-cutover snapshot so SHA-256 verification fails
    fs.writeFileSync(snapshotPath, '{"tampered":true}', 'utf8');
    const sentinelBefore = fs.readFileSync(roomsJsonPath, 'utf8');

    // ON startup MUST fail closed and retain transition journal + untouched rooms.json
    const onRefused = new SqliteRoomStorage({ dataDir }).load();
    expect(onRefused.unavailable).toMatch(/snapshot|SHA-256|refusing|transition/i);
    expect(fs.existsSync(transitionPath)).toBe(true);
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(sentinelBefore);

    // OFF startup MUST ALSO fail closed and retain transition journal + untouched rooms.json
    const offRefused = new JsonRoomStorage(dataDir).load();
    expect(offRefused.unavailable).toMatch(/snapshot|SHA-256|refusing|transition/i);
    expect(fs.existsSync(transitionPath)).toBe(true);
    expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(sentinelBefore);
  });

  it('18. Section 42 immutable cutoverId identity: replaced DB with different cutoverId while local sentinel and authority file agree refuses BOTH ON reopen and live export', async () => {
    // Direct unit check on doRoomsCutoverMarkersMatch
    const baseMarker = {
      version: 1 as const,
      authoritative: true,
      cutoverId: '11111111-1111-4111-8111-111111111111',
      tookAuthorityAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
      sentinelSha256: 'a'.repeat(64),
    };
    expect(doRoomsCutoverMarkersMatch(baseMarker, { ...baseMarker })).toBe(true);
    expect(doRoomsCutoverMarkersMatch(baseMarker, { ...baseMarker, cutoverId: '22222222-2222-4222-8222-222222222222' })).toBe(false);
    expect(doRoomsCutoverMarkersMatch(baseMarker, { ...baseMarker, tookAuthorityAt: '2026-12-07T01:00:00.000Z' })).toBe(false);
    expect(doRoomsCutoverMarkersMatch(baseMarker, { ...baseMarker, sentinelSha256: 'b'.repeat(64) })).toBe(false);
    expect(doRoomsCutoverMarkersMatch(baseMarker, { ...baseMarker, authoritative: false })).toBe(false);
    expect(doRoomsCutoverMarkersMatch(undefined, baseMarker)).toBe(false);

    // Cutover folder A
    const rootA = makeTmpDir('lattice-s4-sec42-id-a-');
    const dataDirA = path.join(rootA, 'data');
    const projectDirA = path.join(rootA, 'project');
    const hSqlA = makeAppHarness({ dataDir: dataDirA, projectDir: projectDirA, roomsSqlite: true, shadowDb: true, port: 49436 });
    await hSqlA.ctx.nativeHosts!.start();
    const roomA = hSqlA.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Cutover A Room',
      claudeSessionId: hSqlA.cs.id,
      codexSessionId: hSqlA.xs.id,
    });
    hSqlA.ctx.rooms.send(roomA.room.id, { idempotencyKey: randomUUID(), text: 'msg-in-cutover-a', quiet: true });
    await hSqlA.stop();

    const roomsJsonPathA = path.join(dataDirA, 'rooms', 'rooms.json');
    const authorityPathA = path.join(dataDirA, 'rooms', 'sqlite-authority.json');
    const sentinelA = JSON.parse(fs.readFileSync(roomsJsonPathA, 'utf8'));
    const authorityA = JSON.parse(fs.readFileSync(authorityPathA, 'utf8'));
    expect(typeof authorityA.cutoverId).toBe('string');
    expect(authorityA.cutoverId.length).toBeGreaterThan(10);
    expect(sentinelA.cutoverId).toBe(authorityA.cutoverId);

    // Subcase A: Replace DB's cutoverId with a different cutoverId while sentinelSha256 & tookAuthorityAt STILL match local sentinel & authority file!
    const sentinelBefore = fs.readFileSync(roomsJsonPathA, 'utf8');
    const tamperDb = LatticeDb.open(dataDirA);
    try {
      const rawRow = tamperDb.rawDb
        .prepare('SELECT value FROM metadata WHERE key = ?')
        .get(META_ROOMS_SQLITE_AUTHORITY_JSON) as { value: string };
      const parsed = JSON.parse(rawRow.value);
      expect(parsed.cutoverId).toBe(authorityA.cutoverId);
      const replaced = { ...parsed, cutoverId: randomUUID() };
      tamperDb.transaction((raw) => {
        raw
          .prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)')
          .run(META_ROOMS_SQLITE_AUTHORITY_JSON, JSON.stringify(replaced));
      });
    } finally {
      tamperDb.close();
    }

    // ON reopen MUST refuse fail-closed
    const onRefusedA = new SqliteRoomStorage({ dataDir: dataDirA }).load();
    expect(onRefusedA.unavailable).toMatch(/cutover|disagree|authority|identity/i);

    // Live rollback export MUST refuse fail-closed (CONFLICT) leaving rooms.json untouched
    let exportErrA: (Error & { code?: string }) | undefined;
    try {
      exportSqliteRoomsToJson(dataDirA);
    } catch (e) {
      exportErrA = e as Error & { code?: string };
    }
    expect(exportErrA).toBeDefined();
    expect(exportErrA?.code).toBe('CONFLICT');
    expect(fs.readFileSync(roomsJsonPathA, 'utf8')).toBe(sentinelBefore);

    // Subcase B: Replace entire lattice.sqlite with a separate authoritative cutover DB from folder B
    const rootB = makeTmpDir('lattice-s4-sec42-id-b-');
    const dataDirB = path.join(rootB, 'data');
    const projectDirB = path.join(rootB, 'project');
    const hSqlB = makeAppHarness({ dataDir: dataDirB, projectDir: projectDirB, roomsSqlite: true, shadowDb: true, port: 49437 });
    await hSqlB.ctx.nativeHosts!.start();
    hSqlB.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Cutover B Room',
      claudeSessionId: hSqlB.cs.id,
      codexSessionId: hSqlB.xs.id,
    });
    await hSqlB.stop();

    const dbPathA = path.join(dataDirA, 'lattice', 'lattice.sqlite');
    const dbPathB = path.join(dataDirB, 'lattice', 'lattice.sqlite');
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(`${dbPathA}${suffix}`, { force: true });
    }
    fs.copyFileSync(dbPathB, dbPathA);

    const onRefusedB = new SqliteRoomStorage({ dataDir: dataDirA }).load();
    expect(onRefusedB.unavailable).toMatch(/cutover|disagree|authority|identity|sentinel/i);
    let exportErrB: (Error & { code?: string }) | undefined;
    try {
      exportSqliteRoomsToJson(dataDirA);
    } catch (e) {
      exportErrB = e as Error & { code?: string };
    }
    expect(exportErrB).toBeDefined();
    expect(exportErrB?.code).toBe('CONFLICT');
    expect(fs.readFileSync(roomsJsonPathA, 'utf8')).toBe(sentinelBefore);
  }, 30_000);

  it('19. Section 42 honest restore-failure reporting: failed post-write verification when backup restore fails throws UNRESOLVED RECOVERY REQUIRED and never claims backup restored', async () => {
    const root = makeTmpDir('lattice-s4-sec42-restore-fail-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');

    const hSql = makeAppHarness({ dataDir, projectDir, roomsSqlite: true, shadowDb: true, port: 49438 });
    await hSql.ctx.nativeHosts!.start();
    const created = hSql.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Restore Failure Room',
      claudeSessionId: hSql.cs.id,
      codexSessionId: hSql.xs.id,
    });
    hSql.ctx.rooms.send(created.room.id, { idempotencyKey: randomUUID(), text: 'must-report-unresolved', quiet: true });
    await hSql.stop();

    const roomsDir = path.join(dataDir, 'rooms');
    const authorityPath = path.join(roomsDir, 'sqlite-authority.json');

    // Subcase A: Backup deleted before restore runs -> restore fails -> MUST report UNRESOLVED RECOVERY REQUIRED (never claiming restored!)
    let errMissingBackup: (Error & { code?: string }) | undefined;
    try {
      exportSqliteRoomsToJson(dataDir, {
        onAfterTargetWrite: (targetPath: string) => {
          fs.writeFileSync(targetPath, '{"corruptedAfterWrite":true}', 'utf8');
          for (const entry of fs.readdirSync(roomsDir)) {
            if (entry.startsWith('rooms.json.pre-export.') && entry.endsWith('.bak')) {
              fs.rmSync(path.join(roomsDir, entry), { force: true });
            }
          }
        },
      });
    } catch (e) {
      errMissingBackup = e as Error & { code?: string };
    }
    expect(errMissingBackup).toBeDefined();
    expect(errMissingBackup?.code).toBe('EXPORT_VERIFICATION_FAILED');
    expect(errMissingBackup?.message).toContain('UNRESOLVED RECOVERY REQUIRED');
    expect(errMissingBackup?.message).toMatch(/pre-export\..*\.bak/i);
    expect(errMissingBackup?.message).not.toMatch(/pre-export sentinel restored|backup restored/i);
    expect(JSON.parse(fs.readFileSync(authorityPath, 'utf8')).authoritative).toBe(true);

    // Subcase B: Backup path unreadable (replaced by directory -> EISDIR during readFileSync) -> MUST report UNRESOLVED RECOVERY REQUIRED with exact restore error!
    // First restore sentinel back so O-5 allows another export attempt
    const roDb = LatticeDb.open(dataDir, { readOnly: true });
    let origMarker: any;
    try {
      origMarker = JSON.parse(
        (roDb.rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(META_ROOMS_SQLITE_AUTHORITY_JSON) as { value: string }).value,
      );
    } finally {
      roDb.close();
    }
    // Re-run on a fresh folder for Subcase B so sentinel matches cleanly
    const rootB = makeTmpDir('lattice-s4-sec42-restore-eisdir-');
    const dataDirB = path.join(rootB, 'data');
    const projectDirB = path.join(rootB, 'project');
    const hSqlB = makeAppHarness({ dataDir: dataDirB, projectDir: projectDirB, roomsSqlite: true, shadowDb: true, port: 49439 });
    await hSqlB.ctx.nativeHosts!.start();
    hSqlB.ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Restore EISDIR Room',
      claudeSessionId: hSqlB.cs.id,
      codexSessionId: hSqlB.xs.id,
    });
    await hSqlB.stop();
    const roomsDirB = path.join(dataDirB, 'rooms');
    let errEisdir: (Error & { code?: string }) | undefined;
    try {
      exportSqliteRoomsToJson(dataDirB, {
        onAfterTargetWrite: (targetPath: string) => {
          fs.writeFileSync(targetPath, '{"corruptedAfterWriteB":true}', 'utf8');
          for (const entry of fs.readdirSync(roomsDirB)) {
            if (entry.startsWith('rooms.json.pre-export.') && entry.endsWith('.bak')) {
              const bakPath = path.join(roomsDirB, entry);
              fs.rmSync(bakPath, { force: true });
              fs.mkdirSync(bakPath);
            }
          }
        },
      });
    } catch (e) {
      errEisdir = e as Error & { code?: string };
    }
    expect(errEisdir).toBeDefined();
    expect(errEisdir?.code).toBe('EXPORT_VERIFICATION_FAILED');
    expect(errEisdir?.message).toContain('UNRESOLVED RECOVERY REQUIRED');
    expect(errEisdir?.message).toMatch(/pre-export\..*\.bak/i);
    expect(errEisdir?.message).toMatch(/EISDIR|illegal operation on a directory/i);
    expect(errEisdir?.message).not.toMatch(/pre-export sentinel restored|backup restored/i);
    void origMarker;
  }, 30_000);

  it('20. Two-store coexistence (unified db.restoreSchemaCompatibilityBoundary) from Robin synthetic v5 marker: never lowers v6 when peer authority store is active, cleanly restores v5/user_version=4 when peer is inactive', () => {
    const ROBIN_V5_WRITTEN_AT = '2026-12-06T09:00:00.000Z';
    const seedRobinV5Folder = (prefix: string) => {
      const dataDir = makeTmpDir(prefix);
      fs.mkdirSync(path.join(dataDir, 'rooms'), { recursive: true });
      fs.mkdirSync(path.join(dataDir, 'orchestration'), { recursive: true });

      const richRooms = buildRichRoomState(dataDir);
      const roomsJsonPath = path.join(dataDir, 'rooms', 'rooms.json');
      const roomsOriginalBytes = JSON.stringify(richRooms);
      fs.writeFileSync(roomsJsonPath, roomsOriginalBytes, 'utf8');

      const orchState = {
        schemaVersion: ORCH_SCHEMA,
        bootCount: 1,
        managed: { version: 1 as const, nextSeq: 1, sessions: [], actions: [], requests: [], cursors: {} },
        dispatches: [],
        roles: {},
        attentionMarks: {},
        usage: { buckets: {} },
        associations: [],
        links: [],
        relationsRev: 0,
      };
      const stateJsonPath = path.join(dataDir, 'orchestration', 'state.json');
      const stateOriginalBytes = JSON.stringify(orchState, null, 2);
      fs.writeFileSync(stateJsonPath, stateOriginalBytes, 'utf8');

      // Initialize SQLite at user_version 4 with the owner’s exact v5 feature set recorded in metadata & schema.json
      const initDb = LatticeDb.open(dataDir);
      try {
        initDb.rawDb
          .prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('sqlite_only_features', ?)")
          .run(JSON.stringify(['orchestration_v2', 'worktree_pool']));
        const uv = Number((initDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
        expect(uv).toBe(4);
      } finally {
        initDb.close();
      }
      writeLatticeSchemaMarker(dataDir, {
        store: 'lattice',
        version: 5,
        minReader: 5,
        ignoredByOlder: false,
        writtenAt: ROBIN_V5_WRITTEN_AT,
        sqliteOnlyFeatures: ['orchestration_v2', 'worktree_pool'],
      });
      return { dataDir, roomsJsonPath, roomsOriginalBytes, stateJsonPath, stateOriginalBytes };
    };

    // Case 1: agents_sqlite IS authoritative (minReader: 6, user_version: 6) -> uncommitted rooms_sqlite cutover undone
    //         => minReader stays 6, PRAGMA user_version stays 6, agents_sqlite stays intact (NEVER lowered!), rooms_sqlite removed.
    {
      const { dataDir, roomsJsonPath, roomsOriginalBytes } = seedRobinV5Folder('lattice-coexist-agents-active-');
      const agentsCutover = executeAgentsSqliteCutover(dataDir, { fenceLegacyStateJson: true });
      expect(agentsCutover.marker.authoritative).toBe(true);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({
        store: 'lattice',
        version: 6,
        minReader: 6,
        ignoredByOlder: false,
      });
      expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).toEqual(
        expect.arrayContaining(['orchestration_v2', 'worktree_pool', 'agents_sqlite']),
      );

      // Simulate crashed uncommitted rooms_sqlite cutover (after sentinel write, before DB commit)
      const crashedRooms = new SqliteRoomStorage({
        dataDir,
        onAfterSentinelBeforeDbCommit: () => {
          throw new Error('simulated uncommitted rooms cutover crash while agents_sqlite is authoritative');
        },
      }).load();
      expect(crashedRooms.unavailable).toBeTruthy();
      expect(fs.existsSync(path.join(dataDir, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(true);

      // Undo uncommitted rooms_sqlite cutover via unified db.restoreSchemaCompatibilityBoundary
      const jsonStorage = new JsonRoomStorage(dataDir);
      const recoveredRooms = jsonStorage.load();
      expect(recoveredRooms.unavailable).toBeUndefined();
      expect(recoveredRooms.state.rooms).toHaveLength(1);
      expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(roomsOriginalBytes);
      expect(fs.existsSync(path.join(dataDir, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(false);

      const markerAfter = readLatticeSchemaMarker(dataDir);
      expect(markerAfter).toMatchObject({
        store: 'lattice',
        version: 6,
        minReader: 6,
        ignoredByOlder: false,
      });
      expect(markerAfter?.sqliteOnlyFeatures).toEqual(
        expect.arrayContaining(['orchestration_v2', 'worktree_pool', 'agents_sqlite']),
      );
      expect(markerAfter?.sqliteOnlyFeatures).not.toContain('rooms_sqlite');

      const roDb = LatticeDb.open(dataDir, { readOnly: true });
      try {
        const uv = Number((roDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
        expect(uv).toBe(6);
        const agentsAuth = roDb.rawDb
          .prepare("SELECT value FROM metadata WHERE key = 'agents_sqlite_authoritative'")
          .get() as { value?: string } | undefined;
        expect(agentsAuth?.value).toBe('1');
      } finally {
        roDb.close();
      }
    }

    // Case 2: rooms_sqlite is NOT authoritative -> uncommitted agents_sqlite cutover undone
    //         => schema.json cleanly restores { version: 5, minReader: 5, ignoredByOlder: false, sqliteOnlyFeatures: ['orchestration_v2', 'worktree_pool'] }
    //            AND PRAGMA user_version === 4!
    {
      const { dataDir, stateJsonPath, stateOriginalBytes } = seedRobinV5Folder('lattice-coexist-rooms-inactive-');
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          fenceLegacyStateJson: true,
          onAfterFenceBeforeDbCommit: () => {
            throw new Error('simulated uncommitted agents cutover crash with rooms_sqlite inactive');
          },
        }),
      ).toThrow(/simulated uncommitted agents cutover crash/);

      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(6);
      const db = LatticeDb.open(dataDir);
      try {
        const recovery = recoverInterruptedAgentsCutover(dataDir, db);
        expect(recovery).toMatchObject({
          outcome: 'undone',
          compatibilityRestored: true,
          retainedMinReader: 5,
        });
        const uv = Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
        expect(uv).toBe(4);
      } finally {
        db.close();
      }

      expect(fs.readFileSync(stateJsonPath, 'utf8')).toBe(stateOriginalBytes);
      expect(readLatticeSchemaMarker(dataDir)).toEqual({
        store: 'lattice',
        version: 5,
        minReader: 5,
        ignoredByOlder: false,
        writtenAt: ROBIN_V5_WRITTEN_AT,
        sqliteOnlyFeatures: ['orchestration_v2', 'worktree_pool'],
      });
    }

    // Case 3 (symmetric): rooms_sqlite IS authoritative (minReader: 6, user_version: 6) -> uncommitted agents_sqlite cutover undone
    //         => minReader stays 6, PRAGMA user_version stays 6, rooms_sqlite stays intact (NEVER lowered!), agents_sqlite removed.
    {
      const { dataDir, stateJsonPath, stateOriginalBytes } = seedRobinV5Folder('lattice-coexist-rooms-active-');
      const roomsCutover = new SqliteRoomStorage({ dataDir }).load();
      expect(roomsCutover.unavailable).toBeUndefined();
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(6);

      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          fenceLegacyStateJson: true,
          onAfterFenceBeforeDbCommit: () => {
            throw new Error('simulated uncommitted agents cutover crash while rooms_sqlite is authoritative');
          },
        }),
      ).toThrow(/simulated uncommitted agents cutover crash/);

      const db = LatticeDb.open(dataDir);
      try {
        const recovery = recoverInterruptedAgentsCutover(dataDir, db);
        expect(recovery).toMatchObject({
          outcome: 'undone',
          compatibilityRestored: false,
          retainedMinReader: 6,
        });
        const uv = Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
        expect(uv).toBe(6);
        const roomsAuth = db.rawDb
          .prepare('SELECT value FROM metadata WHERE key = ?')
          .get(META_ROOMS_SQLITE_AUTHORITATIVE) as { value?: string } | undefined;
        expect(roomsAuth?.value).toBe('1');
      } finally {
        db.close();
      }

      expect(fs.readFileSync(stateJsonPath, 'utf8')).toBe(stateOriginalBytes);
      const markerAfter = readLatticeSchemaMarker(dataDir);
      expect(markerAfter).toMatchObject({
        store: 'lattice',
        version: 6,
        minReader: 6,
        ignoredByOlder: false,
      });
      expect(markerAfter?.sqliteOnlyFeatures).toEqual(
        expect.arrayContaining(['orchestration_v2', 'worktree_pool', 'rooms_sqlite']),
      );
      expect(markerAfter?.sqliteOnlyFeatures).not.toContain('agents_sqlite');
    }
  });

  it('21. Aura Section 54 follow-up end-to-end compatibility matrix: legacy v5/header-4, authoritative v6/header-6, and post-provenance v7 reopen, exports, and both-store interrupted recovery', async () => {
    const buildIdentityUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'build-identity.mjs')).href;
    const buildIdentity = (await import(/* @vite-ignore */ buildIdentityUrl)) as {
      readSchemaStates: (dir: string) => unknown[];
      rollbackCompat: (states: unknown[], target?: { dataSchemas?: Record<string, { reads: number }> }) => { ok: boolean; problems: string[]; fine: string[] };
    };
    const targetReads5 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };
    const targetReads6 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 6 } } };
    const targetReads7 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 7 } } };

    const LEGACY_V5_WRITTEN_AT = '2026-12-06T10:30:00.000Z';
    const seedLegacyV5Folder = (prefix: string) => {
      const dataDir = makeTmpDir(prefix);
      fs.mkdirSync(path.join(dataDir, 'rooms'), { recursive: true });
      fs.mkdirSync(path.join(dataDir, 'orchestration'), { recursive: true });

      const richRooms = buildRichRoomState(dataDir);
      const roomsJsonPath = path.join(dataDir, 'rooms', 'rooms.json');
      const roomsOriginalBytes = JSON.stringify(richRooms);
      fs.writeFileSync(roomsJsonPath, roomsOriginalBytes, 'utf8');

      const orchState: OrchestrationState = {
        schemaVersion: ORCH_SCHEMA,
        bootCount: 1,
        managed: { version: 1 as const, nextSeq: 1, sessions: [], actions: [], requests: [], events: [], cursors: {} },
        dispatches: [],
        roles: [],
        attentionMarks: {},
        usage: {},
        associations: [],
        links: [],
        relationsRev: 0,
        updatedAt: LEGACY_V5_WRITTEN_AT,
      };
      const stateJsonPath = path.join(dataDir, 'orchestration', 'state.json');
      const stateOriginalBytes = JSON.stringify(orchState, null, 2);
      fs.writeFileSync(stateJsonPath, stateOriginalBytes, 'utf8');

      // Seed SQLite at user_version 4 with legacy worktree_pool + revision_annotations (one pre-existing annotation row)
      let initialAnnotationId = '';
      const initDb = LatticeDb.open(dataDir);
      try {
        initDb.markSqliteOnlyFeature('worktree_pool');
        const reviews = new RevisionReviewStore(initDb);
        const initialAnn = reviews.createAnnotation({
          projectId: 'proj_s4',
          repositoryKey: 'repo_matrix',
          revisionRef: '1111111111111111111111111111111111111111',
          filePath: 'src/matrix.ts',
          side: 'after',
          startLine: 5,
          endLine: 6,
          lineAnchorContent: ['const alpha = 1;', 'const beta = 2;'],
          body: 'Existing v5 annotation',
          authorKind: 'human',
          authorId: 'owner',
        });
        initialAnnotationId = initialAnn.id;
        expect(Number((initDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      } finally {
        initDb.close();
      }
      writeLatticeSchemaMarker(dataDir, {
        store: 'lattice',
        version: 5,
        minReader: 5,
        ignoredByOlder: false,
        writtenAt: LEGACY_V5_WRITTEN_AT,
        sqliteOnlyFeatures: ['worktree_pool', 'revision_annotations'],
      });
      return { dataDir, roomsJsonPath, roomsOriginalBytes, stateJsonPath, stateOriginalBytes, orchState, initialAnnotationId };
    };

    const readUserVersion = (dataDir: string): number => {
      const ro = LatticeDb.open(dataDir, { readOnly: true });
      try {
        return Number((ro.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      } finally {
        ro.close();
      }
    };

    // -------------------------------------------------------------------------
    // 1. Legacy v5 / header-4 folder (worktree_pool + revision_annotations):
    //    - adding a new annotation via RevisionReviewStore.createAnnotation stays minReader: 5, user_version: 4
    //      (existing revision_annotations NOT silently reclassified as v7)
    //    - rollbackCompat to reads: 5 & reads: 6 passes
    //    - interrupted agents & rooms cutover recovery restores minReader: 5, user_version: 4
    // -------------------------------------------------------------------------
    {
      const { dataDir, roomsJsonPath, roomsOriginalBytes, stateJsonPath, stateOriginalBytes } = seedLegacyV5Folder(
        'lattice-s54-legacy-v5-',
      );

      const db = LatticeDb.open(dataDir);
      try {
        const reviews = new RevisionReviewStore(db);
        expect(reviews.hasProvenanceColumns()).toBe(false);
        reviews.createAnnotation({
          projectId: 'proj_s4',
          repositoryKey: 'repo_matrix',
          revisionRef: '1111111111111111111111111111111111111111',
          filePath: 'src/matrix.ts',
          side: 'after',
          startLine: 10,
          endLine: 11,
          lineAnchorContent: ['return alpha + beta;', '}'],
          body: 'Second legacy v5 annotation',
          authorKind: 'human',
          authorId: 'owner',
        });
        expect(reviews.hasProvenanceColumns()).toBe(false);
        expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      } finally {
        db.close();
      }

      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({
        store: 'lattice',
        version: 5,
        minReader: 5,
        ignoredByOlder: false,
      });
      expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).toEqual(
        expect.arrayContaining(['worktree_pool', 'revision_annotations']),
      );
      expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).not.toContain('revision_annotation_provenance');
      expect(readUserVersion(dataDir)).toBe(4);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads5).ok).toBe(true);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(true);

      // Interrupted agents cutover -> recovers cleanly to minReader: 5, user_version: 4
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          fenceLegacyStateJson: true,
          onAfterFenceBeforeDbCommit: () => {
            throw new Error('simulated interrupted agents cutover on legacy v5 folder');
          },
        }),
      ).toThrow(/simulated interrupted agents cutover/);
      expect(fs.existsSync(path.join(dataDir, 'lattice', AGENTS_CUTOVER_TRANSITION_FILE))).toBe(true);

      const dbAgentsRec = LatticeDb.open(dataDir);
      try {
        const rec = recoverInterruptedAgentsCutover(dataDir, dbAgentsRec);
        expect(rec).toMatchObject({ outcome: 'undone', compatibilityRestored: true, retainedMinReader: 5 });
        expect(Number((dbAgentsRec.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      } finally {
        dbAgentsRec.close();
      }
      expect(fs.existsSync(path.join(dataDir, 'lattice', AGENTS_CUTOVER_TRANSITION_FILE))).toBe(false);
      expect(fs.readFileSync(stateJsonPath, 'utf8')).toBe(stateOriginalBytes);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ version: 5, minReader: 5, ignoredByOlder: false });
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads5).ok).toBe(true);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(true);

      // Interrupted rooms cutover -> recovers cleanly to minReader: 5, user_version: 4
      const crashedRooms = new SqliteRoomStorage({
        dataDir,
        onAfterSentinelBeforeDbCommit: () => {
          throw new Error('simulated interrupted rooms cutover on legacy v5 folder');
        },
      }).load();
      expect(crashedRooms.unavailable).toBeTruthy();
      expect(fs.existsSync(path.join(dataDir, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(true);

      const recoveredRooms = new JsonRoomStorage(dataDir).load();
      expect(recoveredRooms.unavailable).toBeUndefined();
      expect(fs.existsSync(path.join(dataDir, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(false);
      expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(roomsOriginalBytes);
      expect(readUserVersion(dataDir)).toBe(4);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ version: 5, minReader: 5, ignoredByOlder: false });
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads5).ok).toBe(true);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(true);
    }

    // -------------------------------------------------------------------------
    // 2. Authoritative v6 / header-6 folder (agents_sqlite + rooms_sqlite) BEFORE provenance activation:
    //    - reopen, exportSqliteAgentsToJson, exportSqliteRoomsToJson, and peer interrupted recovery
    //      preserve minReader: 6, user_version: 6 (reads: 6 compatible; reads: 5 blocked)
    // -------------------------------------------------------------------------
    {
      const { dataDir, roomsJsonPath, roomsOriginalBytes, stateJsonPath, orchState } = seedLegacyV5Folder('lattice-s54-auth-v6-');

      // Cutover agents_sqlite first via production ensureAgentsSqliteCutover -> v6/header-6,
      // then peer interrupted rooms recovery preserves v6/header-6
      const dbAgentsCutover = LatticeDb.open(dataDir);
      try {
        const agentsCutover = ensureAgentsSqliteCutover(dataDir, dbAgentsCutover, orchState, { fenceLegacyStateJson: true });
        expect(agentsCutover.cutoverExecuted).toBe(true);
        expect(agentsCutover.marker?.authoritative).toBe(true);
      } finally {
        dbAgentsCutover.close();
      }
      expect(readUserVersion(dataDir)).toBe(6);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ minReader: 6, ignoredByOlder: false });

      const peerCrashedRooms = new SqliteRoomStorage({
        dataDir,
        onAfterSentinelBeforeDbCommit: () => {
          throw new Error('simulated peer interrupted rooms cutover on v6 folder');
        },
      }).load();
      expect(peerCrashedRooms.unavailable).toBeTruthy();
      const peerRecoveredRooms = new JsonRoomStorage(dataDir).load();
      expect(peerRecoveredRooms.unavailable).toBeUndefined();
      expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(roomsOriginalBytes);
      expect(fs.existsSync(path.join(dataDir, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(false);
      expect(readUserVersion(dataDir)).toBe(6);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ minReader: 6, ignoredByOlder: false });
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads5).ok).toBe(false);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(true);

      // Now cutover rooms_sqlite as well (both agents_sqlite + rooms_sqlite authoritative at v6/header-6)
      const roomsCutover = new SqliteRoomStorage({ dataDir }).load();
      expect(roomsCutover.unavailable).toBeUndefined();
      expect(readUserVersion(dataDir)).toBe(6);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ minReader: 6, ignoredByOlder: false });

      // Reopen writable and confirm zero escalation to v7
      const reopenedV6 = LatticeDb.open(dataDir);
      try {
        expect(Number((reopenedV6.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
        const reviews = new RevisionReviewStore(reopenedV6);
        expect(reviews.hasProvenanceColumns()).toBe(false);
      } finally {
        reopenedV6.close();
      }
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(6);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(true);

      // Live rollback exports for BOTH agents and rooms succeed cleanly on v6 and preserve minReader: 6, user_version: 6
      const agentsExportV6 = exportSqliteAgentsToJson(dataDir, { outputPath: stateJsonPath, liveRollback: true });
      expect(agentsExportV6.verifiedOnDisk).toBe(true);
      const roomsExportV6 = exportSqliteRoomsToJson(dataDir);
      expect(roomsExportV6.verifiedEquivalent).toBe(true);

      expect(readUserVersion(dataDir)).toBe(6);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ minReader: 6, ignoredByOlder: false });
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads5).ok).toBe(false);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(true);
    }

    // -------------------------------------------------------------------------
    // 3a. AFTER provenance activation (reanchorAnnotation triggering lazy migration 007)
    //     on an authoritative v6 folder (agents_sqlite + rooms_sqlite):
    //     - reopen, exportSqliteAgentsToJson, and exportSqliteRoomsToJson succeed cleanly on v7
    //     - PRAGMA user_version === 7 and schema.json minReader === 7 (blocks reads: 6, allows reads: 7)
    // -------------------------------------------------------------------------
    {
      const { dataDir, stateJsonPath, orchState, initialAnnotationId } = seedLegacyV5Folder('lattice-s54-post-prov-export-');
      const dbInitCutover = LatticeDb.open(dataDir);
      try {
        expect(ensureAgentsSqliteCutover(dataDir, dbInitCutover, orchState, { fenceLegacyStateJson: true }).marker?.authoritative).toBe(true);
      } finally {
        dbInitCutover.close();
      }
      expect(new SqliteRoomStorage({ dataDir }).load().unavailable).toBeUndefined();
      expect(readUserVersion(dataDir)).toBe(6);
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(6);

      // Activate provenance via real RevisionReviewStore.reanchorAnnotation -> atomically triggers migration 007
      const dbProv = LatticeDb.open(dataDir);
      try {
        const reviews = new RevisionReviewStore(dbProv);
        const reanchored = reviews.reanchorAnnotation(initialAnnotationId, {
          revisionRef: '2222222222222222222222222222222222222222',
          startLine: 15,
          endLine: 16,
          lineAnchorContent: ['const alpha = 1;', 'const beta = 2;'],
          allowV7Migration: true,
        });
        expect(reanchored.revisionRef).toBe('2222222222222222222222222222222222222222');
        expect(reanchored.provenance).toMatchObject({
          originRevisionRef: '1111111111111111111111111111111111111111',
          originStartLine: 5,
          originEndLine: 6,
          reanchoredFromRef: '1111111111111111111111111111111111111111',
        });
        expect(Number((dbProv.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
      } finally {
        dbProv.close();
      }
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ minReader: 7, ignoredByOlder: false });
      expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(false);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads7).ok).toBe(true);

      // Reopen on v7 verifies checksum and stays read-write
      const reopenedV7 = LatticeDb.open(dataDir);
      try {
        expect(reopenedV7.readOnly).toBe(false);
        expect(Number((reopenedV7.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
        const ann = new RevisionReviewStore(reopenedV7).getAnnotation(initialAnnotationId);
        expect(ann?.provenance?.originRevisionRef).toBe('1111111111111111111111111111111111111111');
      } finally {
        reopenedV7.close();
      }

      // Live exports for BOTH agents and rooms succeed cleanly on v7 and preserve v7/minReader: 7
      const agentsExportV7 = exportSqliteAgentsToJson(dataDir, { outputPath: stateJsonPath, liveRollback: true });
      expect(agentsExportV7.verifiedOnDisk).toBe(true);
      const roomsExportV7 = exportSqliteRoomsToJson(dataDir);
      expect(roomsExportV7.verifiedEquivalent).toBe(true);
      expect(readUserVersion(dataDir)).toBe(7);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ minReader: 7, ignoredByOlder: false });
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(false);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads7).ok).toBe(true);
    }

    // -------------------------------------------------------------------------
    // 3b. AFTER provenance activation (v7/header-7):
    //     - interrupted agents cutover recovery AND interrupted rooms cutover recovery both cleanly undo
    //       their uncommitted cutovers (restoring state.json / rooms.json and removing journals) while
    //       NEVER lowering PRAGMA user_version = 7 or schema.json minReader: 7 (reads: 6 blocked, reads: 7 allowed)
    // -------------------------------------------------------------------------
    {
      const { dataDir, roomsJsonPath, roomsOriginalBytes, stateJsonPath, stateOriginalBytes, initialAnnotationId } = seedLegacyV5Folder(
        'lattice-s54-post-prov-recovery-',
      );

      // Activate provenance via reanchorAnnotation on legacy v5 folder -> advances to v7/header-7
      const dbProv = LatticeDb.open(dataDir);
      try {
        const reviews = new RevisionReviewStore(dbProv);
        const reanchored = reviews.reanchorAnnotation(initialAnnotationId, {
          revisionRef: '2222222222222222222222222222222222222222',
          startLine: 20,
          endLine: 21,
          lineAnchorContent: ['const alpha = 1;', 'const beta = 2;'],
          allowV7Migration: true,
        });
        expect(reanchored.provenance?.originRevisionRef).toBe('1111111111111111111111111111111111111111');
      } finally {
        dbProv.close();
      }
      expect(readUserVersion(dataDir)).toBe(7);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ minReader: 7, ignoredByOlder: false });

      // Interrupted agents cutover recovery on v7 folder -> undoes cutover, restores state.json, removes journal,
      // NEVER lowers PRAGMA user_version = 7 or schema.json minReader: 7!
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          fenceLegacyStateJson: true,
          onAfterFenceBeforeDbCommit: () => {
            throw new Error('simulated interrupted agents cutover after provenance activation');
          },
        }),
      ).toThrow(/simulated interrupted agents cutover/);
      expect(fs.existsSync(path.join(dataDir, 'lattice', AGENTS_CUTOVER_TRANSITION_FILE))).toBe(true);

      const dbAgentsV7 = LatticeDb.open(dataDir);
      try {
        const agentsRecV7 = recoverInterruptedAgentsCutover(dataDir, dbAgentsV7);
        expect(agentsRecV7).toMatchObject({
          outcome: 'undone',
          compatibilityRestored: false,
          retainedMinReader: 7,
        });
        expect(Number((dbAgentsV7.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
      } finally {
        dbAgentsV7.close();
      }
      expect(fs.existsSync(path.join(dataDir, 'lattice', AGENTS_CUTOVER_TRANSITION_FILE))).toBe(false);
      expect(fs.readFileSync(stateJsonPath, 'utf8')).toBe(stateOriginalBytes);
      expect(readUserVersion(dataDir)).toBe(7);
      const markerAfterAgentsV7 = readLatticeSchemaMarker(dataDir);
      expect(markerAfterAgentsV7).toMatchObject({ minReader: 7, ignoredByOlder: false });
      expect(markerAfterAgentsV7?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');
      expect(markerAfterAgentsV7?.sqliteOnlyFeatures).not.toContain('agents_sqlite');
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(false);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads7).ok).toBe(true);

      // Interrupted rooms cutover recovery on v7 folder -> undoes cutover, restores rooms.json, removes journal,
      // NEVER lowers PRAGMA user_version = 7 or schema.json minReader: 7!
      const crashedRoomsV7 = new SqliteRoomStorage({
        dataDir,
        onAfterSentinelBeforeDbCommit: () => {
          throw new Error('simulated interrupted rooms cutover after provenance activation');
        },
      }).load();
      expect(crashedRoomsV7.unavailable).toBeTruthy();
      expect(fs.existsSync(path.join(dataDir, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(true);

      const dbRoomsV7 = LatticeDb.open(dataDir);
      try {
        const roomsRecV7 = recoverInterruptedRoomsCutover(dataDir, dbRoomsV7);
        expect(roomsRecV7.outcome).toBe('undone');
        expect(Number((dbRoomsV7.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
      } finally {
        dbRoomsV7.close();
      }
      expect(fs.existsSync(path.join(dataDir, 'lattice', ROOMS_CUTOVER_TRANSITION_FILE))).toBe(false);
      expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(roomsOriginalBytes);
      expect(readUserVersion(dataDir)).toBe(7);
      const markerAfterRoomsV7 = readLatticeSchemaMarker(dataDir);
      expect(markerAfterRoomsV7).toMatchObject({ minReader: 7, ignoredByOlder: false });
      expect(markerAfterRoomsV7?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');
      expect(markerAfterRoomsV7?.sqliteOnlyFeatures).not.toContain('rooms_sqlite');
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(false);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads7).ok).toBe(true);
    }
  });

  it('22. BB-5 true abrupt marker-only interruption recovery preserves peer cutover recovery and JSON export before & after recovery on v5/header-4 and v6/header-6 folders', async () => {
    const buildIdentity = (await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'build-identity.mjs')).href)) as {
      readSchemaStates: (dataDir: string) => unknown[];
      rollbackCompat: (states: unknown[], target: { dataSchemas?: Record<string, { reads: number }> }) => { ok: boolean; problems: string[] };
    };
    const targetReads5 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };
    const targetReads6 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 6 } } };
    const ts = '2026-12-08T01:30:00.000Z';

    const seedFolder = (prefix: string) => {
      const dataDir = makeTmpDir(prefix);
      const roomsDir = path.join(dataDir, 'rooms');
      const orchDir = path.join(dataDir, 'orchestration');
      fs.mkdirSync(roomsDir, { recursive: true });
      fs.mkdirSync(orchDir, { recursive: true });

      const roomsState = buildRichRoomState(dataDir);
      const roomsJsonPath = path.join(roomsDir, 'rooms.json');
      const roomsOriginalBytes = `${JSON.stringify(roomsState, null, 2)}\n`;
      fs.writeFileSync(roomsJsonPath, roomsOriginalBytes, 'utf8');

      const orchState: OrchestrationState = {
        schemaVersion: ORCH_SCHEMA,
        bootCount: 2,
        managed: {
          version: 1,
          nextSeq: 1,
          sessions: [
            {
              id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              key: 'managed:claude:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              version: 1,
              provider: 'claude',
              title: 'BB5 Peer Matrix Agent',
              cwd: 'C:\\Temp\\bb5-peer',
              createdBy: 'user',
              kind: 'managed',
              binding: { executor: 'owned-process', writer: 'os' },
              config: { model: 'claude-sonnet-4-6', policy: 'workspace', trustRuntime: true },
              configVersion: 1,
              connection: 'disconnected',
              execution: 'idle',
              outcome: 'unreviewed',
              createdAt: ts,
              updatedAt: ts,
            },
          ],
          actions: [],
          events: [],
          requests: [],
        },
        dispatches: [],
        roles: [],
        attentionMarks: {},
        usage: {},
        associations: [],
        links: [],
        relationsRev: 0,
        updatedAt: ts,
      };
      const stateJsonPath = path.join(orchDir, 'state.json');
      const stateOriginalBytes = `${JSON.stringify(orchState, null, 2)}\n`;
      fs.writeFileSync(stateJsonPath, stateOriginalBytes, 'utf8');

      const initDb = LatticeDb.open(dataDir);
      try {
        initDb.markSqliteOnlyFeature('worktree_pool');
        const reviews = new RevisionReviewStore(initDb);
        reviews.createAnnotation({
          projectId: 'proj_s4',
          repositoryKey: 'repo_bb5',
          revisionRef: '1111111111111111111111111111111111111111',
          filePath: 'src/bb5.ts',
          side: 'after',
          startLine: 1,
          endLine: 2,
          lineAnchorContent: ['const x = 1;', 'const y = 2;'],
          body: 'BB5 pre-interruption note',
          authorKind: 'human',
          authorId: 'owner',
        });
      } finally {
        initDb.close();
      }
      writeLatticeSchemaMarker(dataDir, {
        store: 'lattice',
        version: 5,
        minReader: 5,
        ignoredByOlder: false,
        writtenAt: ts,
        sqliteOnlyFeatures: ['worktree_pool', 'revision_annotations'],
      });
      return { dataDir, roomsJsonPath, roomsOriginalBytes, stateJsonPath, stateOriginalBytes, orchState };
    };

    const readUserVersion = (dataDir: string): number => {
      const ro = LatticeDb.open(dataDir, { readOnly: true });
      try {
        return Number((ro.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      } finally {
        ro.close();
      }
    };

    // 1. Legacy v5/header-4: true abrupt marker-only interruption -> reopen recovers cleanly to v5/header-4 ->
    //    peer interrupted agents & rooms cutover recoveries both still restore v5/header-4 cleanly!
    {
      const { dataDir, roomsJsonPath, roomsOriginalBytes, stateJsonPath, stateOriginalBytes } = seedFolder('lattice-bb5-v5-peer-');
      const priorV5 = readLatticeSchemaMarker(dataDir)!;

      // Simulate true abrupt kill after writing transition journal + v7 schema.json, before SQLite tx.
      writeOptionalMigrationTransition(dataDir, {
        version: 1,
        migrationVersion: 7,
        feature: 'revision_annotation_provenance',
        state: 'migrating',
        priorMarker: priorV5,
        priorUserVersion: 4,
        startedAt: ts,
      });
      writeLatticeSchemaMarker(dataDir, {
        store: 'lattice',
        version: 7,
        minReader: 7,
        ignoredByOlder: false,
        writtenAt: ts,
        sqliteOnlyFeatures: ['worktree_pool', 'revision_annotations', 'revision_annotation_provenance'],
      });

      const dbRec = LatticeDb.open(dataDir);
      dbRec.close();
      expect(fs.existsSync(optionalMigrationTransitionPath(dataDir))).toBe(false);
      expect(readUserVersion(dataDir)).toBe(4);
      expect(readLatticeSchemaMarker(dataDir)).toEqual(priorV5);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads5).ok).toBe(true);

      // Peer interrupted agents cutover recovery still restores v5/header-4!
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          fenceLegacyStateJson: true,
          onAfterFenceBeforeDbCommit: () => {
            throw new Error('simulated interrupted agents cutover post-BB5 recovery');
          },
        }),
      ).toThrow(/post-BB5 recovery/);
      const dbAgents = LatticeDb.open(dataDir);
      try {
        expect(recoverInterruptedAgentsCutover(dataDir, dbAgents)).toMatchObject({
          outcome: 'undone',
          compatibilityRestored: true,
          retainedMinReader: 5,
        });
      } finally {
        dbAgents.close();
      }
      expect(fs.readFileSync(stateJsonPath, 'utf8')).toBe(stateOriginalBytes);
      expect(readUserVersion(dataDir)).toBe(4);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ version: 5, minReader: 5, ignoredByOlder: false });

      // Peer interrupted rooms cutover recovery still restores v5/header-4!
      const crashedRooms = new SqliteRoomStorage({
        dataDir,
        onAfterSentinelBeforeDbCommit: () => {
          throw new Error('simulated interrupted rooms cutover post-BB5 recovery');
        },
      }).load();
      expect(crashedRooms.unavailable).toBeTruthy();
      expect(new JsonRoomStorage(dataDir).load().unavailable).toBeUndefined();
      expect(fs.readFileSync(roomsJsonPath, 'utf8')).toBe(roomsOriginalBytes);
      expect(readUserVersion(dataDir)).toBe(4);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ version: 5, minReader: 5, ignoredByOlder: false });
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads5).ok).toBe(true);
    }

    // 2. Authoritative v6/header-6 (agents_sqlite + rooms_sqlite):
    //    - Read-only diagnostic export works BEFORE recovery while leaving interrupted state untouched;
    //    - True abrupt marker-only interruption recovers cleanly to v6/header-6 on reopen;
    //    - Live exports for BOTH agents and rooms succeed AFTER recovery, preserving minReader: 6 and user_version: 6!
    {
      const { dataDir, stateJsonPath, orchState } = seedFolder('lattice-bb5-v6-peer-');
      const dbCut = LatticeDb.open(dataDir);
      try {
        expect(ensureAgentsSqliteCutover(dataDir, dbCut, orchState, { fenceLegacyStateJson: true }).marker?.authoritative).toBe(true);
      } finally {
        dbCut.close();
      }
      expect(new SqliteRoomStorage({ dataDir }).load().unavailable).toBeUndefined();
      const priorV6 = readLatticeSchemaMarker(dataDir)!;
      expect(priorV6.minReader).toBe(6);
      expect(readUserVersion(dataDir)).toBe(6);

      // Write exact abrupt marker-only interruption state (no catch unwind).
      writeOptionalMigrationTransition(dataDir, {
        version: 1,
        migrationVersion: 7,
        feature: 'revision_annotation_provenance',
        state: 'migrating',
        priorMarker: priorV6,
        priorUserVersion: 6,
        startedAt: ts,
      });
      writeLatticeSchemaMarker(dataDir, {
        store: 'lattice',
        version: 7,
        minReader: 7,
        ignoredByOlder: false,
        writtenAt: ts,
        sqliteOnlyFeatures: [...(priorV6.sqliteOnlyFeatures ?? []), 'revision_annotation_provenance'],
      });

      // Read-only diagnostic export works BEFORE recovery without mutating the interrupted journal or state.json!
      const diagOut = path.join(makeTmpDir('lattice-bb5-diag-'), 'pre-recovery-diag.json');
      const diagRes = exportSqliteAgentsToJson(dataDir, { outputPath: diagOut });
      expect(diagRes.verifiedOnDisk).toBe(true);
      expect(fs.existsSync(optionalMigrationTransitionPath(dataDir))).toBe(true);

      // Reopen recovers cleanly to exact priorV6 (minReader: 6, user_version: 6) and removes journal!
      const dbRecovered = LatticeDb.open(dataDir);
      dbRecovered.close();
      expect(fs.existsSync(optionalMigrationTransitionPath(dataDir))).toBe(false);
      expect(readUserVersion(dataDir)).toBe(6);
      expect(readLatticeSchemaMarker(dataDir)).toEqual(priorV6);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads5).ok).toBe(false);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(true);

      // Live exports for BOTH agents and rooms succeed AFTER recovery and preserve v6/header-6!
      const agentsExport = exportSqliteAgentsToJson(dataDir, { outputPath: stateJsonPath, liveRollback: true });
      expect(agentsExport.verifiedOnDisk).toBe(true);
      expect(agentsExport.authorityCleared).toBe(true);
      const roomsExport = exportSqliteRoomsToJson(dataDir);
      expect(roomsExport.verifiedEquivalent).toBe(true);
      expect(readUserVersion(dataDir)).toBe(6);
      expect(readLatticeSchemaMarker(dataDir)).toMatchObject({ minReader: 6, ignoredByOlder: false });
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads5).ok).toBe(false);
      expect(buildIdentity.rollbackCompat(buildIdentity.readSchemaStates(dataDir), targetReads6).ok).toBe(true);
    }
  });
});
