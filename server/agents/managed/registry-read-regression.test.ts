import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '../../../shared/unified.js';
import { createContext, type AppContext } from '../../app.js';
import { loadConfig } from '../../config.js';
import { LatticeDb } from '../../db/lattice-db.js';
import {
  deterministicLegacyAgentId,
  importLegacyManagedState,
  type LegacyTeamParticipantHint,
} from '../../db/shadow-import.js';
import { pageCookieName, readPageKey } from '../../lib/page-key.js';
import { readNativeHostFlags } from '../../native-hosts/flags.js';
import { toPersistentAgentId } from '../../orchestration/v2/live-bridges.js';
import { startServer } from '../../start.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'lattice-bc-reg-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function expectedCanonicalAgentId(sessionId: string): string {
  return `agent_${sha256Hex(`agent:session:${sessionId}`).slice(0, 16)}`;
}

function makeFixtureSession(
  overrides: Partial<ManagedSession> & Pick<ManagedSession, 'id' | 'provider' | 'title'>,
): ManagedSession {
  const createdAt = overrides.createdAt ?? '2026-12-01T10:00:00.000Z';
  const updatedAt = overrides.updatedAt ?? '2026-12-01T11:00:00.000Z';
  return {
    id: overrides.id,
    key: overrides.key ?? `managed:${overrides.provider}:${overrides.id}`,
    version: 1,
    provider: overrides.provider,
    title: overrides.title,
    projectId: overrides.projectId ?? 'proj-bc-reg',
    cwd: overrides.cwd ?? path.join(os.tmpdir(), 'bc-reg-repo'),
    createdBy: 'user',
    kind: 'managed',
    binding: overrides.binding ?? {
      nativeId: `native-${overrides.id}`,
      executor: 'owned-process',
      writer: 'os',
    },
    config: overrides.config ?? {
      model: 'fixture-model-a',
      effort: 'medium',
      policy: 'review',
      access: 'restricted',
      role: 'review',
      network: 'off',
      approvals: 'scoped',
      trustRuntime: true,
    },
    configVersion: overrides.configVersion ?? 1,
    connection: overrides.connection ?? 'disconnected',
    execution: overrides.execution ?? 'finished',
    outcome: overrides.outcome ?? 'unreviewed',
    createdAt,
    updatedAt,
    ...(overrides.archivedAt ? { archivedAt: overrides.archivedAt } : {}),
  };
}

function writeStateJson(dataDir: string, sessions: ManagedSession[]): string {
  const orchDir = path.join(dataDir, 'orchestration');
  fs.mkdirSync(orchDir, { recursive: true });
  const stateFile = path.join(orchDir, 'state.json');
  fs.writeFileSync(
    stateFile,
    JSON.stringify(
      {
        schemaVersion: 7,
        bootCount: 1,
        managed: {
          version: 1,
          nextSeq: 1,
          sessions,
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
        updatedAt: '2026-12-01T12:00:00.000Z',
      },
      null,
      2,
    ),
    'utf8',
  );
  return stateFile;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Part B (bc-registry): unified agent ID, incremental sync, stale fallback, and no direct rooms.json reads', () => {
  it('produces one byte-identical canonical agent ID across shadow-import, live-bridges, and rooms-sqlite and leaves zero orphan rows when team hints change', () => {
    const vectorSessionId = 'ms-vector-01';
    const expected = expectedCanonicalAgentId(vectorSessionId);
    expect(expected).toBe('agent_485e3b04cdcea220');

    const hintA: LegacyTeamParticipantHint = {
      participantId: 'part-alpha',
      teamId: 'team-alpha',
      handle: 'builder-a',
      role: 'edit',
      color: 1,
    };
    const hintB: LegacyTeamParticipantHint = {
      participantId: 'part-beta',
      teamId: 'team-beta',
      handle: 'reviewer-b',
      role: 'review',
      color: 3,
    };

    expect(deterministicLegacyAgentId(vectorSessionId)).toBe(expected);
    expect(deterministicLegacyAgentId(vectorSessionId, hintA)).toBe(expected);
    expect(deterministicLegacyAgentId(vectorSessionId, hintB)).toBe(expected);
    expect(toPersistentAgentId(vectorSessionId)).toBe(expected);
    expect(toPersistentAgentId(expected)).toBe(expected);

    // Changing a session's team hint updates metadata on the SAME agent row and leaves zero orphan agent rows.
    const dataDir = makeTempDir();
    const repoDir = makeTempDir('lattice-bc-repo-');
    const sess1 = 'sess-team-mover-1';
    const sess2 = 'sess-duplicate-name-2';
    writeStateJson(dataDir, [
      makeFixtureSession({ id: sess1, provider: 'claude', title: 'Atlas Builder', cwd: repoDir }),
      // Distinct session with the same normalized name: must NEVER auto-merge.
      makeFixtureSession({ id: sess2, provider: 'codex', title: '  atlas   builder ', cwd: repoDir }),
    ]);

    const db = LatticeDb.open(dataDir);
    try {
      const roomsDir = path.join(dataDir, 'rooms');
      fs.mkdirSync(roomsDir, { recursive: true });
      const roomsFile = path.join(roomsDir, 'rooms.json');

      const writeTeamRoom = (teamId: string, participantId: string, color: number, role: string) => {
        fs.writeFileSync(
          roomsFile,
          JSON.stringify({
            schemaVersion: 2,
            rooms: [],
            messages: [],
            deliveries: [],
            nextSeq: {},
            teams: [
              {
                id: teamId,
                key: `key-${teamId}`,
                name: teamId,
                participants: [
                  { id: participantId, handle: 'atlas', role, sessionId: sess1, provider: 'claude', joinedAt: '2026-12-01T10:00:00.000Z', color },
                ],
              },
            ],
            tasks: [],
            actions: [],
            activity: [],
            artifacts: [],
          }),
          'utf8',
        );
      };

      writeTeamRoom('team-1', 'part-1', 0, 'edit');
      const first = importLegacyManagedState(db, { dataDir });
      expect(first.status).toBe('completed');
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c).toBe(2);
      expect(first.candidateDuplicates).toHaveLength(1);
      expect(first.candidateDuplicates[0]?.autoMerged).toBe(false);

      const expectedId1 = expectedCanonicalAgentId(sess1);
      const beforeRow = db.rawDb.prepare('SELECT id, hue, role_defaults_json FROM agents WHERE id = ?').get(expectedId1) as {
        id: string;
        hue: number;
        role_defaults_json: string;
      } | undefined;
      expect(beforeRow?.id).toBe(expectedId1);
      expect(beforeRow?.hue).toBe(177); // SLOT_HUES[0]

      // Move sess1 to a different team & participant ID with new color & role.
      writeTeamRoom('team-2', 'part-99', 2, 'coordinate');
      const second = importLegacyManagedState(db, { dataDir });
      expect(second.status).toBe('completed');
      // ZERO orphan rows: still exactly 2 agents!
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c).toBe(2);
      const afterRow = db.rawDb.prepare('SELECT id, hue, role_defaults_json FROM agents WHERE id = ?').get(expectedId1) as {
        id: string;
        hue: number;
        role_defaults_json: string;
      };
      expect(afterRow.id).toBe(expectedId1);
      expect(afterRow.hue).toBe(342); // SLOT_HUES[2]
      expect(JSON.parse(afterRow.role_defaults_json).role).toBe('coordinate');
      expect(second.candidateDuplicates).toHaveLength(1);
      expect(second.candidateDuplicates[0]?.autoMerged).toBe(false);
    } finally {
      db.close();
    }
  });

  it('syncs ManagedSessions create/configure/rename/archive/unarchive incrementally to SQLite so list() and RoomService admission see updated policy/tools/grants immediately, and falls back to live JSON on stale SQLite rows', async () => {
    const dataDir = makeTempDir('lattice-bc-live-');
    const repoDir = makeTempDir('lattice-bc-live-repo-');
    const port = await findFreePort();

    const v2Flags = {
      ...readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }),
      processHost: false,
      fsWatch: false,
      terminalHost: false,
      providerV3: false,
      worktreePool: false,
      shadowDb: true,
    };

    let ctx: AppContext | undefined;
    const svc = await startServer({
      config: loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: v2Flags,
      agentRegistryRead: true,
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });

    try {
      await ctx!.agentRegistryShadow!.whenStartupImportIdle();
      const managed = ctx!.agents.managed!;
      const shadow = ctx!.agentRegistryShadow!;
      const rooms = ctx!.rooms;
      const db = ctx!.nativeHosts!.shadowDb!.db;

      expect(shadow.registryReadEnabled).toBe(true);

      const projectId = 'proj-bc-reg';
      ctx!.store.mutate((s) => {
        s.projects.push({
          id: projectId,
          name: 'BC Registry Repo',
          slug: 'bc-registry-repo',
          rootPath: repoDir,
          status: 'active',
          tags: [],
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedAt: '2026-12-01T10:00:00.000Z',
        });
      });

      // 1. Create two Codex sessions in the same project folder starting as read-only ('review').
      const s1 = managed.create({
        idempotencyKey: 'bc-reg-create-s1',
        provider: 'codex',
        title: 'Coder One',
        projectId,
        config: {
          model: 'gpt-5-codex',
          policy: 'review',
          access: 'restricted',
          role: 'review',
          network: 'off',
          approvals: 'scoped',
          trustRuntime: true,
        },
      });
      const s2 = managed.create({
        idempotencyKey: 'bc-reg-create-s2',
        provider: 'codex',
        title: 'Coder Two',
        projectId,
        config: {
          model: 'gpt-5-codex',
          policy: 'workspace',
          access: 'restricted',
          role: 'edit',
          network: 'off',
          approvals: 'scoped',
          trustRuntime: true,
        },
      });

      // Immediately after create(), SQLite has fresh rows -> list() gets registry hits with zero stale fallbacks.
      const listAfterCreate = managed.list();
      const s1Listed = listAfterCreate.find((s) => s.id === s1.id)!;
      expect(s1Listed.title).toBe('Coder One');
      expect(s1Listed.config.policy).toBe('review');
      const statsAfterCreate = shadow.getReadStats() as {
        registryReadEnabled: boolean;
        hits: number;
        fallbacks: number;
        staleFallbacks?: number;
      };
      expect(statsAfterCreate.hits).toBeGreaterThanOrEqual(2);
      expect(statsAfterCreate.staleFallbacks).toBe(0);

      // 2. Configure s1 to widen to workspace + tools:['git'] + grants:['skills'] without restart.
      const compareSpy = vi.spyOn(shadow, 'compareDrift');
      managed.configure(
        s1.id,
        s1.configVersion,
        {
          model: 'gpt-5-codex',
          policy: 'workspace',
          access: 'restricted',
          role: 'edit',
          network: 'off',
          approvals: 'scoped',
          tools: ['git'],
          grants: ['skills'],
          trustRuntime: true,
        },
        true,
      );
      // Hot mutation path MUST NOT synchronously run full compareDrift().
      expect(compareSpy).not.toHaveBeenCalled();

      const listAfterConfigure = managed.list();
      const s1Configured = listAfterConfigure.find((s) => s.id === s1.id)!;
      expect(s1Configured.config.policy).toBe('workspace');
      expect(s1Configured.config.tools).toEqual(['git']);
      expect(s1Configured.config.grants).toEqual(['skills']);
      const statsAfterConfigure = shadow.getReadStats() as {
        hits: number;
        staleFallbacks?: number;
      };
      expect(statsAfterConfigure.hits).toBeGreaterThan(statsAfterCreate.hits);
      expect(statsAfterConfigure.staleFallbacks).toBe(0);

      // 3. Real RoomService admission path (`rooms.ts:1105-1130`):
      // Mark s1 active (writing in repoDir), create a room with s1 & s2, send to s2 -> s2 MUST wait for folder conflict!
      vi.spyOn(managed, 'activation').mockReturnValue(undefined);
      const sendSpy = vi.spyOn(managed, 'send').mockRejectedValue(new Error('s2 must not be admitted while s1 is writing'));
      const rawS1 = managed.get(s1.id);
      rawS1.execution = 'running';
      const room = rooms.create({
        idempotencyKey: 'bc-reg-room-1',
        title: 'Admission Test Room',
        participants: [
          { handle: 'one', sessionId: s1.id },
          { handle: 'two', sessionId: s2.id },
        ],
      });
      rooms.send(room.room.id, {
        idempotencyKey: 'bc-reg-msg-1',
        text: '@two check folder conflict',
      });
      await new Promise((r) => setTimeout(r, 30));
      const snap = rooms.snapshot(room.room.id);
      const d2 = snap.deliveries.find((d) => d.sessionId === s2.id);
      expect(d2).toBeDefined();
      expect(d2?.state).toBe('queued');
      expect(d2?.waitKind).toBe('conflict');
      expect(d2?.waiting).toContain('writing in the same folder');
      expect(sendSpy).not.toHaveBeenCalled();
      // Stop the room scheduler before marking s1 finished so s2's queued delivery does not dispatch during cleanup.
      rooms.stop();
      rawS1.execution = 'finished';

      // 4. Rename, archive, unarchive incrementally update SQLite immediately.
      await managed.rename(s1.id, 'Coder One Renamed');
      expect(managed.list().find((s) => s.id === s1.id)?.title).toBe('Coder One Renamed');
      managed.archive(s1.id);
      const agentId1 = expectedCanonicalAgentId(s1.id);
      const archivedAgentRow = db.rawDb.prepare('SELECT status, archived_at FROM agents WHERE id = ?').get(agentId1) as {
        status: string;
        archived_at: string | null;
      };
      expect(archivedAgentRow.status).toBe('archived');
      expect(archivedAgentRow.archived_at).toBeTruthy();
      managed.unarchive(s1.id);
      expect(managed.list().find((s) => s.id === s1.id)?.title).toBe('Coder One Renamed');

      // 5. Artificially make SQLite row stale (both row divergence AND stale metadata stamp) ->
      // projectReadSession MUST fall back immediately to live JSON and increment staleFallbacks!
      db.rawDb
        .prepare(
          `UPDATE agents SET display_name = 'Stale Old Title', role_defaults_json = ? WHERE id = ?`,
        )
        .run(
          JSON.stringify({ role: 'review', policy: 'review', access: 'restricted', network: 'off', model: 'stale-model' }),
          agentId1,
        );

      const beforeStaleStats = shadow.getReadStats();
      const listOnStale = managed.list();
      const s1OnStale = listOnStale.find((s) => s.id === s1.id)!;
      expect(s1OnStale.title).toBe('Coder One Renamed');
      expect(s1OnStale.config.policy).toBe('workspace');
      expect(s1OnStale.config.tools).toEqual(['git']);
      expect(s1OnStale.config.grants).toEqual(['skills']);

      const afterStaleStats = shadow.getReadStats();
      expect(afterStaleStats.staleFallbacks).toBeGreaterThan(beforeStaleStats.staleFallbacks);

      // Verify HTTP route also serves live JSON truth instead of stale SQLite row.
      const key = readPageKey(dataDir);
      const statusRes = await fetch(`${svc.url}/api/managed/status`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as { sessions: ManagedSession[] };
      const httpS1 = statusJson.sessions.find((s) => s.id === s1.id)!;
      expect(httpS1.title).toBe('Coder One Renamed');
      expect(httpS1.config.policy).toBe('workspace');
      expect(httpS1.config.tools).toEqual(['git']);
      expect(httpS1.config.grants).toEqual(['skills']);

      // 6. Verify onSessionMutation never reads rooms.json from disk.
      const readSyncSpy = vi.spyOn(fs, 'readFileSync');
      await managed.rename(s1.id, 'Coder One Final');
      const roomsReads = readSyncSpy.mock.calls.filter(([p]) => String(p).endsWith('rooms.json'));
      expect(roomsReads).toEqual([]);
      // Re-synced row is fresh again -> hits increase, staleFallbacks unchanged!
      const beforeFreshStats = shadow.getReadStats();
      expect(managed.list().find((s) => s.id === s1.id)?.title).toBe('Coder One Final');
      const afterFreshStats = shadow.getReadStats();
      expect(afterFreshStats.hits).toBeGreaterThan(beforeFreshStats.hits);
      expect(afterFreshStats.staleFallbacks).toBe(beforeFreshStats.staleFallbacks);
    } finally {
      await svc.stop();
    }
  }, 30_000);

  it('eliminates direct rooms.json reads in shadow-import when live teamHints are passed or SQLite rooms is authoritative', () => {
    const dataDir = makeTempDir('lattice-bc-norooms-');
    const repoDir = makeTempDir('lattice-bc-norooms-repo-');
    const sessId = 'sess-norooms-1';
    writeStateJson(dataDir, [
      makeFixtureSession({ id: sessId, provider: 'claude', title: 'Live Hint Agent', cwd: repoDir }),
    ]);

    // Plant intentionally corrupt rooms.json on disk: any direct read/parse of rooms.json MUST fail the test!
    const roomsDir = path.join(dataDir, 'rooms');
    fs.mkdirSync(roomsDir, { recursive: true });
    fs.writeFileSync(path.join(roomsDir, 'rooms.json'), '{CORRUPT_ROOMS_JSON_MUST_NOT_BE_READ', 'utf8');

    // Case A: live in-memory teamHints passed via ShadowImportOptions.
    const dbA = LatticeDb.open(dataDir);
    try {
      const liveHints = new Map<string, LegacyTeamParticipantHint>([
        [sessId, { participantId: 'part-live', teamId: 'team-live', handle: 'live-agent', role: 'coordinate', color: 4 }],
      ]);
      const summaryA = importLegacyManagedState(dbA, {
        dataDir,
        teamHints: liveHints,
      } as Parameters<typeof importLegacyManagedState>[1]);
      expect(summaryA.status).toBe('completed');
      expect(summaryA.importedAgents).toBe(1);
      const rowA = dbA.rawDb
        .prepare('SELECT id, hue, role_defaults_json FROM agents WHERE id = ?')
        .get(expectedCanonicalAgentId(sessId)) as { id: string; hue: number; role_defaults_json: string };
      expect(rowA.hue).toBe(201); // SLOT_HUES[4]
      expect(JSON.parse(rowA.role_defaults_json).role).toBe('coordinate');
    } finally {
      dbA.close();
    }

    // Case B: SQLite rooms_sqlite is authoritative (metadata rooms_sqlite_authoritative + rooms_store:aux) and NO teamHints passed.
    const dataDirB = makeTempDir('lattice-bc-sqlite-rooms-');
    writeStateJson(dataDirB, [
      makeFixtureSession({ id: sessId, provider: 'claude', title: 'SQLite Hint Agent', cwd: repoDir }),
    ]);
    fs.mkdirSync(path.join(dataDirB, 'rooms'), { recursive: true });
    fs.writeFileSync(path.join(dataDirB, 'rooms', 'rooms.json'), '{CORRUPT_ROOMS_JSON_MUST_NOT_BE_READ', 'utf8');

    const dbB = LatticeDb.open(dataDirB);
    try {
      dbB.transaction((raw) => {
        raw.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('rooms_sqlite_authoritative', '1');
        raw.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run(
          'rooms_store:aux',
          JSON.stringify({
            teams: [
              {
                id: 'team-sqlite',
                participants: [
                  { id: 'part-sql', handle: 'sql-agent', role: 'test', sessionId: sessId, color: 6 },
                ],
              },
            ],
            tasks: [],
            actions: [],
            activity: [],
            artifacts: [],
          }),
        );
      });

      const summaryB = importLegacyManagedState(dbB, { dataDir: dataDirB });
      expect(summaryB.status).toBe('completed');
      expect(summaryB.importedAgents).toBe(1);
      const rowB = dbB.rawDb
        .prepare('SELECT id, hue, role_defaults_json FROM agents WHERE id = ?')
        .get(expectedCanonicalAgentId(sessId)) as { id: string; hue: number; role_defaults_json: string };
      expect(rowB.hue).toBe(148); // SLOT_HUES[6]
      expect(JSON.parse(rowB.role_defaults_json).role).toBe('test');
    } finally {
      dbB.close();
    }
  });
});
