import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../app.js';
import { loadConfig } from '../config.js';
import { call, createApp } from '../__tests__/helpers.js';
import { LatticeDb } from './lattice-db.js';
import { importLegacyManagedState } from './shadow-import.js';
import { prepareRoomsShadowBackup } from '../orchestration/rooms-sqlite.js';
import { AgentRegistryShadowCoordinator } from '../agents/managed/registry-shadow.js';
import { LatticePersistenceOwner } from './persistence-owner.js';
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
    projectId: 'proj-commit3',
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

describe('Part A Commit 3 — shadow import bounds/backups, drift off hot paths, /api/workspace channel, WAL-safe room backup', () => {
  it('shadow-import: skips unchanged receipt before touching backups, keeps single valid primary backup on state change, caps corrupt recovery backups at 2, and respects budgetMs rollback', () => {
    const dataDir = mkTemp('lattice-c3-import-');
    const cwd = mkTemp('lattice-c3-repo-');
    const stateFile = writeState(dataDir, [makeSession('sess-1', 'Agent One', cwd), makeSession('sess-2', 'Agent Two', cwd)], 1);
    const db = LatticeDb.open(dataDir);
    cleanups.push(() => db.close());

    // 1. First import creates primary .pre-sqlite.bak.
    const first = importLegacyManagedState(db);
    expect(first.status).toBe('completed');
    expect(first.stateBackup?.status).toBe('created');
    const primaryBak = `${stateFile}.pre-sqlite.bak`;
    expect(fs.existsSync(primaryBak)).toBe(true);
    const originalBakBytes = fs.readFileSync(primaryBak);

    // 2. Second import on UNCHANGED state skips immediately BEFORE touching backups or starting a write tx.
    const second = importLegacyManagedState(db);
    expect(second.status).toBe('skipped');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.importedAgents).toBe(2);

    // 3. Mutating state.json keeps the ONE valid primary .pre-sqlite.bak (NO rotated .pre-sqlite.<hash8>.bak!).
    writeState(dataDir, [makeSession('sess-1', 'Agent One Updated', cwd), makeSession('sess-2', 'Agent Two', cwd)], 2);
    const third = importLegacyManagedState(db);
    expect(third.status).toBe('completed');
    expect(third.stateBackup?.status).toBe('verified_existing');
    expect(fs.readFileSync(primaryBak).equals(originalBakBytes)).toBe(true);
    const rotatedFiles = fs.readdirSync(path.dirname(stateFile)).filter((f) => /^state\.json\.pre-sqlite\.[a-f0-9]{8}\.bak$/.test(f));
    expect(rotatedFiles).toEqual([]);

    // 4. Corrupt primary backup: recovery backups are capped at MAX_RECOVERY_BACKUPS = 2.
    fs.writeFileSync(primaryBak, '{"corrupt":', 'utf8');
    for (let boot = 10; boot < 14; boot += 1) {
      writeState(dataDir, [makeSession('sess-1', `Agent Boot ${boot}`, cwd)], boot);
      const rec = importLegacyManagedState(db);
      expect(rec.stateBackup?.status).toBe('recovered_corrupt_primary');
    }
    const recoveryFiles = fs.readdirSync(path.dirname(stateFile)).filter((f) => /^state\.json\.pre-sqlite\.[a-f0-9]{8}\.bak$/.test(f));
    expect(recoveryFiles.length).toBeLessThanOrEqual(2);

    // 5. budgetMs abort inside session loop rolls back cleanly with status: 'deferred' and zero partial rows.
    const budgetDir = mkTemp('lattice-c3-budget-');
    writeState(budgetDir, [
      makeSession('b-1', 'B1', cwd),
      makeSession('b-2', 'B2', cwd),
      makeSession('b-3', 'B3', cwd),
    ], 1);
    const db2 = LatticeDb.open(budgetDir);
    cleanups.push(() => db2.close());
    let tick = 1000;
    const deferred = importLegacyManagedState(db2, {
      budgetMs: 50,
      nowMs: () => {
        tick += 30;
        return tick;
      },
    } as Parameters<typeof importLegacyManagedState>[1]);
    expect(deferred.status).toBe('deferred');
    expect((db2.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c).toBe(0);
    expect((db2.rawDb.prepare('SELECT COUNT(*) AS c FROM execution_sessions').get() as { c: number }).c).toBe(0);
  });

  it('AgentRegistryShadowCoordinator keeps drift off onSessionMutation and status/getDriftSummary hot paths and supports async bounded startup import', async () => {
    const dataDir = mkTemp('lattice-c3-drift-');
    const cwd = mkTemp('lattice-c3-drift-repo-');
    const sessions = [makeSession('d-1', 'Drift Agent', cwd)];
    writeState(dataDir, sessions, 1);

    const owner = await LatticePersistenceOwner.open(dataDir);
    cleanups.push(() => owner.close());

    let teamHintsReads = 0;
    const coord = new AgentRegistryShadowCoordinator({
      dataDir,
      getPersistence: () => owner,
      getSessions: () => sessions,
      getTeamHints: () => {
        teamHintsReads += 1;
        return new Map();
      },
    });

    // Async bounded startup import exists and completes cleanly.
    expect(typeof (coord as unknown as { runStartupShadowImportAsync?: unknown }).runStartupShadowImportAsync).toBe('function');
    const summary = await (coord as unknown as { runStartupShadowImportAsync: (o?: { budgetMs?: number }) => Promise<{ status: string } | undefined> }).runStartupShadowImportAsync({ budgetMs: 2_000 });
    expect(summary?.status).toBe('completed');

    // Spy on compareDrift AFTER startup import: neither onSessionMutation nor getDriftSummary/getDriftReport may invoke it!
    const compareSpy = vi.spyOn(coord, 'compareDrift');
    teamHintsReads = 0;

    coord.managedHook().onSessionMutation!({ kind: 'rename', session: { ...sessions[0]!, title: 'Renamed' } });
    const driftSummary = coord.getDriftSummary();
    const driftReport = coord.getDriftReport();

    expect(compareSpy).not.toHaveBeenCalled();
    expect(teamHintsReads).toBe(0);
    expect(driftSummary.checked).toBe(true);
    expect(driftReport).toBeDefined();
  });

  it('GET /api/workspace reads nativeHosts.channel directly without calling status() (survives status() throwing)', async () => {
    const root = mkTemp('lattice-c3-ws-');
    const dataDirV2 = path.join(root, 'v2');
    const dataDirV1 = path.join(root, 'v1');
    fs.mkdirSync(dataDirV2, { recursive: true });
    fs.mkdirSync(dataDirV1, { recursive: true });

    const ctxV2 = createContext(
      loadConfig({ dataDir: dataDirV2, vaultPath: path.join(root, 'missing-vault') }),
      { seedReal: false, discoverVault: false, nativeHostsOptions: { installChannel: 'v2' } },
    );
    void ctxV2.rooms.stop();
    cleanups.push(() => ctxV2.agents.managed?.shutdown());
    vi.spyOn(ctxV2.nativeHosts!, 'status').mockImplementation(() => {
      throw new Error('status() must NOT be called by /api/workspace');
    });
    const resV2 = await call(createApp(ctxV2), 'GET', '/api/workspace');
    expect(resV2.status).toBe(200);
    expect(resV2.json.installChannel).toBe('v2');

    const ctxV1 = createContext(
      loadConfig({ dataDir: dataDirV1, vaultPath: path.join(root, 'missing-vault') }),
      { seedReal: false, discoverVault: false, nativeHostsOptions: { installChannel: 'v1' } },
    );
    void ctxV1.rooms.stop();
    cleanups.push(() => ctxV1.agents.managed?.shutdown());
    vi.spyOn(ctxV1.nativeHosts!, 'status').mockImplementation(() => {
      throw new Error('status() must NOT be called by /api/workspace');
    });
    const resV1 = await call(createApp(ctxV1), 'GET', '/api/workspace');
    expect(resV1.status).toBe(200);
    expect(resV1.json.installChannel).toBeUndefined();
  });

  it('rooms-sqlite pre-first-copy SQLite backup uses WAL-safe VACUUM INTO (WAL-only rows preserved & integrity_check === ok)', () => {
    const dataDir = mkTemp('lattice-c3-wal-');
    const db = LatticeDb.open(dataDir);
    cleanups.push(() => db.close());

    // Disable autocheckpoint so newly committed rows stay in the -wal file and are NOT flushed into the main .sqlite file.
    db.rawDb.exec('PRAGMA wal_autocheckpoint = 0;');
    db.rawDb.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('wal_only_sentinel', 'present_only_in_wal')").run();

    // Run startup prepareRoomsShadowBackup off the save path to create the WAL-consistent standalone SQLite backup.
    prepareRoomsShadowBackup(db);

    const bakPath = `${db.dbPath}.pre-rooms-shadow.bak`;
    expect(fs.existsSync(bakPath)).toBe(true);

    // Open the standalone .bak file (zero -wal file beside it): must pass integrity_check AND contain the WAL-only row!
    const bakDb = new DatabaseSync(bakPath, { readOnly: true });
    try {
      const integrity = bakDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
      expect(integrity.integrity_check).toBe('ok');
      const row = bakDb.prepare("SELECT value FROM metadata WHERE key = 'wal_only_sentinel'").get() as { value?: string } | undefined;
      expect(row?.value).toBe('present_only_in_wal');
    } finally {
      bakDb.close();
    }
  });
});
