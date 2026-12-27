import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../app.js';
import { loadConfig } from '../config.js';
import { LatticeDb } from './lattice-db.js';
import { LatticePersistenceOwner } from './persistence-owner.js';
import { importLegacyManagedState } from './shadow-import.js';
import { AgentRegistryShadowCoordinator } from '../agents/managed/registry-shadow.js';
import { prepareRoomsShadowBackup } from '../orchestration/rooms-sqlite.js';
import { NativeHostsManager } from '../native-hosts/manager.js';
import type { ManagedSession } from '../../shared/unified.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSession(id: string, title: string, cwd: string): ManagedSession {
  return {
    id,
    key: `managed:claude:${id}`,
    version: 1,
    provider: 'claude',
    title,
    projectId: 'proj-followup-c',
    cwd,
    createdBy: 'user',
    kind: 'managed',
    binding: { nativeId: `native-${id}`, executor: 'owned-process', writer: 'os' },
    config: {
      model: 'claude-fixture',
      policy: 'workspace',
      access: 'restricted',
      role: 'edit',
      network: 'off',
      approvals: 'scoped',
      trustRuntime: true,
    },
    configVersion: 1,
    connection: 'disconnected',
    execution: 'finished',
    outcome: 'unreviewed',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T11:00:00.000Z',
  };
}

function writeState(dataDir: string, sessions: ManagedSession[], bootCount = 1): string {
  const orchDir = path.join(dataDir, 'orchestration');
  fs.mkdirSync(orchDir, { recursive: true });
  const stateFile = path.join(orchDir, 'state.json');
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      schemaVersion: 7,
      bootCount,
      managed: { version: 1, nextSeq: 1, sessions, actions: [], events: [], requests: [] },
      dispatches: [],
      roles: [],
      attentionMarks: {},
      usage: {},
      associations: [],
      links: [],
      relationsRev: 0,
      updatedAt: '2026-12-01T12:00:00.000Z',
    }, null, 2),
    'utf8',
  );
  return stateFile;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('Part A Follow-up C — Resumable non-blocking startup import, System incomplete indicator, and 3 minors', () => {
  it('Resumable startup import: chunks commits with shadow_import:cursor, resumes cleanly after mid-import cancel/restart, and surfaces incomplete status in System', async () => {
    const dataDir = mkTemp('lattice-fc-resume-');
    const cwd = mkTemp('lattice-fc-repo-');
    const sessions = Array.from({ length: 65 }, (_, i) => makeSession(`sess-${String(i).padStart(3, '0')}`, `Agent ${i}`, cwd));
    writeState(dataDir, sessions, 1);

    const owner1 = await LatticePersistenceOwner.open(dataDir);
    cleanups.push(() => owner1.close());

    const coord1 = new AgentRegistryShadowCoordinator({
      dataDir,
      getPersistence: () => owner1,
      getSessions: () => sessions,
      getTeamHints: () => new Map(),
    });
    const ext1 = coord1 as unknown as {
      startStartupShadowImport?: (opts?: { sliceSessions?: number; sliceBudgetMs?: number; tickDelayMs?: number }) => void;
      stopStartupShadowImport?: () => void;
      whenStartupImportIdle?: () => Promise<unknown>;
    };
    expect(typeof ext1.startStartupShadowImport).toBe('function');
    expect(typeof ext1.stopStartupShadowImport).toBe('function');
    expect(typeof ext1.whenStartupImportIdle).toBe('function');

    // Start non-blocking chunked import (25 sessions/slice, small delay between ticks) and cancel mid-flight!
    // The time budget is out of the way here: on a busy PC a 25 ms one ended the first slice at 17 sessions.
    ext1.startStartupShadowImport!({ sliceSessions: 25, sliceBudgetMs: 5_000, tickDelayMs: 40 });
    // Wait for first chunk to persist cursor
    const deadline = Date.now() + 3_000;
    let cursorRow: { value?: string } | undefined;
    while (Date.now() < deadline) {
      cursorRow = owner1.db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'shadow_import:cursor'").get() as { value?: string } | undefined;
      if (cursorRow?.value) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(cursorRow?.value).toBeTruthy();

    // Stop mid-import and confirm incomplete state is surfaced clearly!
    ext1.stopStartupShadowImport!();
    await ext1.whenStartupImportIdle!();

    const midSummary = coord1.getDriftSummary() as unknown as {
      importCompleted?: boolean;
      importInProgress?: boolean;
      importProcessedSessions?: number;
      importTotalSessions?: number;
      lastImportStatus?: string;
    };
    expect(midSummary.importCompleted).toBe(false);
    expect(midSummary.importInProgress).toBe(false);
    expect(midSummary.importProcessedSessions).toBeGreaterThanOrEqual(25);
    expect(midSummary.importProcessedSessions).toBeLessThan(65);
    expect(midSummary.importTotalSessions).toBe(65);
    expect(midSummary.lastImportStatus).toBe('deferred');

    // System status track detail must surface the incomplete startup import clearly!
    const mgr = new NativeHostsManager({ dataDir, flags: { shadowDb: true }, live: false });
    mgr.bindAgentRegistryDriftSummary(() => coord1.getDriftSummary());
    const statusMid = mgr.status();
    const shadowTrackMid = statusMid.tracks.find((t) => t.id === 'B-rooms-shadow');
    expect(shadowTrackMid?.detail).toMatch(/incomplete|deferred|25\/65|50\/65/i);
    await owner1.close();

    // Restart with a fresh persistence owner & coordinator: MUST resume from shadow_import:cursor and finish!
    const owner2 = await LatticePersistenceOwner.open(dataDir);
    cleanups.push(() => owner2.close());
    const coord2 = new AgentRegistryShadowCoordinator({
      dataDir,
      getPersistence: () => owner2,
      getSessions: () => sessions,
      getTeamHints: () => new Map(),
    });
    const ext2 = coord2 as unknown as {
      startStartupShadowImport: (opts?: { sliceSessions?: number; sliceBudgetMs?: number; tickDelayMs?: number }) => void;
      whenStartupImportIdle: () => Promise<{ status: string } | undefined>;
    };
    ext2.startStartupShadowImport({ sliceSessions: 25, sliceBudgetMs: 25, tickDelayMs: 5 });
    await ext2.whenStartupImportIdle();

    const finalSummary = coord2.getDriftSummary() as unknown as {
      importCompleted?: boolean;
      importInProgress?: boolean;
      importProcessedSessions?: number;
      importTotalSessions?: number;
      lastImportStatus?: string;
    };
    expect(finalSummary.importCompleted).toBe(true);
    expect(finalSummary.importInProgress).toBe(false);
    expect(finalSummary.importProcessedSessions).toBe(65);
    expect(finalSummary.importTotalSessions).toBe(65);
    expect(finalSummary.lastImportStatus).toBe('completed');
    // Cursor must be cleared on completion and all 65 agents persisted.
    const clearedCursor = owner2.db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'shadow_import:cursor'").get();
    expect(clearedCursor).toBeUndefined();
    const agentCount = (owner2.db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c;
    expect(agentCount).toBe(65);
  }, 20_000);

  it('Minor 1: prunes pre-existing pile of 6 .pre-sqlite.<sha8>.bak files down to 0 when primary .pre-sqlite.bak is valid JSON (both on import AND on unchanged-receipt skip)', () => {
    const dataDir = mkTemp('lattice-fc-m1-');
    const cwd = mkTemp('lattice-fc-m1-repo-');
    const stateFile = writeState(dataDir, [makeSession('m1-1', 'Agent M1', cwd)], 1);
    const db = LatticeDb.open(dataDir);
    cleanups.push(() => db.close());

    // First import creates valid primary .pre-sqlite.bak.
    const first = importLegacyManagedState(db);
    expect(first.status).toBe('completed');
    const primaryBak = `${stateFile}.pre-sqlite.bak`;
    expect(fs.existsSync(primaryBak)).toBe(true);

    // Seed 6 leftover dc9743fc rotated backups alongside the valid primary backup.
    const hashes = ['11111111', '22222222', '33333333', '44444444', '55555555', '66666666'];
    for (const h of hashes) {
      fs.writeFileSync(`${stateFile}.pre-sqlite.${h}.bak`, '{"stale":true}', 'utf8');
    }
    const listRotated = () => fs.readdirSync(path.dirname(stateFile)).filter((f) => /^state\.json\.pre-sqlite\.[a-f0-9]{8}\.bak$/.test(f));
    expect(listRotated()).toHaveLength(6);

    // 1. Unchanged-receipt skip MUST clean all 6 leftover rotated backups while keeping primary .pre-sqlite.bak!
    const skipped = importLegacyManagedState(db);
    expect(skipped.status).toBe('skipped');
    expect(fs.existsSync(primaryBak)).toBe(true);
    expect(listRotated()).toEqual([]);

    // 2. Seed 6 again and mutate state.json -> verifyOrCreateAtomicBackup MUST also clean all 6!
    for (const h of hashes) {
      fs.writeFileSync(`${stateFile}.pre-sqlite.${h}.bak`, '{"stale":true}', 'utf8');
    }
    expect(listRotated()).toHaveLength(6);
    writeState(dataDir, [makeSession('m1-1', 'Agent M1 Updated', cwd)], 2);
    const updated = importLegacyManagedState(db);
    expect(updated.status).toBe('completed');
    expect(fs.existsSync(primaryBak)).toBe(true);
    expect(listRotated()).toEqual([]);
  });

  it('Minor 2: computes pure-arithmetic ageMs on read in both AgentRegistryDriftSummary and RoomsShadowDriftSummary and renders human-readable age in System status', async () => {
    const dataDir = mkTemp('lattice-fc-m2-');
    const cwd = mkTemp('lattice-fc-m2-repo-');
    const sessions = [makeSession('m2-1', 'Age Agent', cwd)];
    writeState(dataDir, sessions, 1);

    let fakeNowMs = Date.parse('2026-12-06T10:00:00.000Z');
    const fakeNow = () => new Date(fakeNowMs);

    const owner = await LatticePersistenceOwner.open(dataDir, { now: fakeNow });
    cleanups.push(() => owner.close());
    const coord = new AgentRegistryShadowCoordinator({
      dataDir,
      getPersistence: () => owner,
      getSessions: () => sessions,
      getTeamHints: () => new Map(),
      now: fakeNow,
    });

    coord.runStartupShadowImport();
    owner.runRoomsComparisonNow({ schemaVersion: 2, rooms: [], messages: [], deliveries: [], nextSeq: {} });

    // Advance virtual clock by 3 minutes and 15 seconds (195_000 ms) WITHOUT running another compare!
    fakeNowMs += 195_000;

    const agentSummary = coord.getDriftSummary() as unknown as { ageMs?: number; checkedAt?: string };
    const roomsSummary = owner.getRoomsDriftSummary() as unknown as { ageMs?: number; checkedAt?: string };

    expect(agentSummary.ageMs).toBe(195_000);
    expect(roomsSummary.ageMs).toBe(195_000);

    // Manager surfaces human-readable age ("3m ago") in System track details.
    const mgr = new NativeHostsManager({ dataDir, flags: { shadowDb: true }, live: false });
    mgr.bindAgentRegistryDriftSummary(() => coord.getDriftSummary());
    mgr.bindRoomsDriftSummary(() => owner.getRoomsDriftSummary());
    const status = mgr.status();
    const agentReadTrack = status.tracks.find((t) => t.id === 'agent-registry-read');
    const shadowTrack = status.tracks.find((t) => t.id === 'B-rooms-shadow');
    expect(agentReadTrack?.detail).toMatch(/3m ago/);
    expect(shadowTrack?.detail).toMatch(/3m ago/);
  });

  it('Minor 3: RoomService.save() NEVER invokes VACUUM INTO while startup prepareRoomsShadowBackup creates the WAL-consistent .pre-rooms-shadow.bak once', async () => {
    const root = mkTemp('lattice-fc-m3-');
    const dataDir = path.join(root, 'data');
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    const cfg = loadConfig({ dataDir, roots: [repoDir], vaultPath: path.join(root, 'missing-vault') });
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true },
    });
    ctx.store.state.projects.push({ id: 'proj_m3', name: 'M3 Repo', rootPath: repoDir, archived: false } as any);
    cleanups.push(async () => {
      await ctx.rooms.stop();
      await ctx.agents.managed?.shutdown();
      await ctx.nativeHosts?.stop();
    });

    await ctx.nativeHosts!.start();
    const db = ctx.nativeHosts!.persistence!.db;
    // Ensure WAL-only row exists before backup test.
    db.rawDb.exec('PRAGMA wal_autocheckpoint = 0;');
    db.rawDb.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('m3_wal_sentinel', 'in_wal_only')").run();

    // Spy on rawDb.exec to prove RoomService.save() / mirrorState() NEVER executes VACUUM INTO!
    const execCalls: string[] = [];
    const origExec = db.rawDb.exec.bind(db.rawDb);
    vi.spyOn(db.rawDb, 'exec').mockImplementation((sql: string) => {
      execCalls.push(sql);
      return origExec(sql);
    });

    // Trigger RoomService.save() via creating a room (which calls the bound shadowHook -> mirrorState).
    const cs = ctx.agents.managed!.create({
      idempotencyKey: 'm3-create-claude',
      provider: 'claude',
      projectId: 'proj_m3',
      cwd: repoDir,
      title: 'C',
      config: { model: 'claude-fixture', policy: 'review', trustRuntime: true },
    });
    const xs = ctx.agents.managed!.create({
      idempotencyKey: 'm3-create-codex',
      provider: 'codex',
      projectId: 'proj_m3',
      cwd: repoDir,
      title: 'X',
      config: { model: 'codex-fixture', policy: 'review', trustRuntime: true },
    });
    ctx.rooms.create({ idempotencyKey: 'm3-room-1', title: 'M3 Save Room', claudeSessionId: cs.id, codexSessionId: xs.id });

    // VACUUM INTO must NOT have been called during RoomService.save()!
    expect(execCalls.some((s) => /VACUUM\s+INTO/i.test(s))).toBe(false);
    const bakPath = `${db.dbPath}.pre-rooms-shadow.bak`;
    expect(fs.existsSync(bakPath)).toBe(false);

    // Now run startup prepareRoomsShadowBackup off the save path -> creates WAL-consistent standalone backup once!
    const createdBak = prepareRoomsShadowBackup(db);
    expect(createdBak).toBeTruthy();
    expect(fs.existsSync(bakPath)).toBe(true);

    const ro = new DatabaseSync(bakPath, { readOnly: true });
    try {
      const integrity = ro.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
      expect(integrity.integrity_check).toBe('ok');
      const row = ro.prepare("SELECT value FROM metadata WHERE key = 'm3_wal_sentinel'").get() as { value?: string } | undefined;
      expect(row?.value).toBe('in_wal_only');
    } finally {
      ro.close();
    }
  }, 20_000);
});
