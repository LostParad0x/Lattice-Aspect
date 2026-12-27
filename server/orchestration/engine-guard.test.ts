import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../app.js';
import { LatticeDb } from '../db/lattice-db.js';
import { NativeHostsManager } from '../native-hosts/manager.js';
import { standInAgentPlaces, testConfig } from '../__tests__/helpers.js';
import { TeamEngineExclusionGuard } from './engine-guard.js';
import {
  syncManagedAgentsToRegistry,
  toPersistentAgentId,
  type ManagedSessionLike,
} from './v2/live-bridges.js';
import { OrchestrationV2FacadeError } from './v2/service-facade.js';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      // Best-effort cleanup of temp SQLite handles and app contexts.
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  vi.restoreAllMocks();
});

function createTempDb(name: string): { readonly dir: string; readonly dbPath: string; readonly db: LatticeDb } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aos-engine-guard-${name}-`));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'lattice.db');
  const db = LatticeDb.open(dbPath);
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  });
  return { dir, dbPath, db };
}

function errorCodeOf(err: unknown): string | undefined {
  return (err as { code?: string } | null | undefined)?.code;
}

describe('BB-4 — Fail-Closed Durable TeamEngineExclusionGuard', () => {
  it('fails closed on deterministic SQLite write failures during acquire, markCustodyState, release, and releaseRun without corrupting or dropping fences', () => {
    const { db } = createTempDb('write-fail');
    const guard = new TeamEngineExclusionGuard({ db });

    // 1. Deterministic SQLite write failure on acquire: must throw UNAVAILABLE and leave ZERO bogus acquired fence in memory or SQLite.
    const rawPrepare = db.rawDb.prepare.bind(db.rawDb);
    const failInsertSpy = vi.spyOn(db.rawDb, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO metadata')) {
        return {
          run: () => {
            throw new Error('simulated SQLITE_FULL on INSERT');
          },
        } as never;
      }
      return rawPrepare(sql);
    });

    let acquireErr: unknown;
    try {
      guard.acquire('team-write-fail', 'v2', 'run_fail_acq');
    } catch (err) {
      acquireErr = err;
    }
    expect(acquireErr).toBeInstanceOf(Error);
    expect(errorCodeOf(acquireErr)).toBe('UNAVAILABLE');
    expect((acquireErr as Error).message).toMatch(/Failed to persist team engine fence/i);
    failInsertSpy.mockRestore();

    // Confirmed absent in both SQLite and in-memory map (no bogus acquired record left behind).
    expect(guard.ownerOf('team-write-fail')).toBeUndefined();
    const rowAfterFailedAcq = db.rawDb
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get('team_engine_guard:team-write-fail');
    expect(rowAfterFailedAcq).toBeUndefined();

    // 2. Normal durable acquire succeeds and persists.
    const acquired = guard.acquire('team-write-fail', 'v2', 'run_real_1');
    expect(acquired).toMatchObject({
      teamId: 'team-write-fail',
      engine: 'v2',
      runId: 'run_real_1',
      custodyState: 'active',
    });

    // 3. Deterministic SQLite write failure on markCustodyState: must throw UNAVAILABLE and preserve prior 'active' state intact.
    const failMarkSpy = vi.spyOn(db.rawDb, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO metadata')) {
        return {
          run: () => {
            throw new Error('simulated SQLITE_IOERR on markCustodyState');
          },
        } as never;
      }
      return rawPrepare(sql);
    });

    let markErr: unknown;
    try {
      guard.markCustodyState('team-write-fail', 'v2', 'run_real_1', 'stop_unconfirmed', 'interrupt unconfirmed');
    } catch (err) {
      markErr = err;
    }
    expect(markErr).toBeInstanceOf(Error);
    expect(errorCodeOf(markErr)).toBe('UNAVAILABLE');
    failMarkSpy.mockRestore();

    expect(guard.ownerOf('team-write-fail')).toMatchObject({
      teamId: 'team-write-fail',
      engine: 'v2',
      runId: 'run_real_1',
      custodyState: 'active',
    });

    // 4. Deterministic SQLite delete failure on release & releaseRun: must throw UNAVAILABLE and RETAIN fence in both SQLite and memory!
    const failDeleteSpy = vi.spyOn(db.rawDb, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('DELETE FROM metadata')) {
        return {
          run: () => {
            throw new Error('simulated SQLITE_IOERR on DELETE');
          },
        } as never;
      }
      return rawPrepare(sql);
    });

    let releaseErr: unknown;
    try {
      guard.release('team-write-fail', 'v2', 'run_real_1');
    } catch (err) {
      releaseErr = err;
    }
    expect(releaseErr).toBeInstanceOf(Error);
    expect(errorCodeOf(releaseErr)).toBe('UNAVAILABLE');

    let releaseRunErr: unknown;
    try {
      guard.releaseRun('v2', 'run_real_1');
    } catch (err) {
      releaseRunErr = err;
    }
    expect(releaseRunErr).toBeInstanceOf(Error);
    expect(errorCodeOf(releaseRunErr)).toBe('UNAVAILABLE');
    failDeleteSpy.mockRestore();

    // Fence MUST still be retained and MUST continue blocking both conflicting legacy and competing v2 starts!
    expect(guard.ownerOf('team-write-fail')).toMatchObject({
      teamId: 'team-write-fail',
      engine: 'v2',
      runId: 'run_real_1',
    });
    expect(() => guard.assertAvailable('team-write-fail', 'legacy')).toThrow(/orchestration v2 run/i);
    expect(() => guard.assertAvailable('team-write-fail', 'v2', 'run_competing')).toThrow(/already has an active v2 run/i);

    // Once DB deletes succeed again, release clears cleanly.
    expect(guard.release('team-write-fail', 'v2', 'run_real_1')).toBe(true);
    expect(guard.ownerOf('team-write-fail')).toBeUndefined();
  });

  it('fails closed on deterministic SQLite read failures and malformed persisted JSON rows without ever deleting existing in-memory fences', () => {
    const { db } = createTempDb('read-corrupt');
    const guard = new TeamEngineExclusionGuard({ db });
    guard.acquire('team-corrupt', 'v2', 'run_protected_1', undefined, { custodyState: 'stop_unconfirmed', reason: 'active custody' });

    // 1. Deterministic SQLite read failure: ownerOf, assertAvailable (both legacy & v2), isOwnedByOther, and syncFromStore MUST fail closed!
    const rawPrepare = db.rawDb.prepare.bind(db.rawDb);
    const failSelectSpy = vi.spyOn(db.rawDb, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('SELECT')) {
        return {
          get: () => {
            throw new Error('simulated SQLITE_CORRUPT on SELECT');
          },
          all: () => {
            throw new Error('simulated SQLITE_CORRUPT on SELECT ALL');
          },
        } as never;
      }
      return rawPrepare(sql);
    });

    for (const fn of [
      () => guard.ownerOf('team-corrupt'),
      () => guard.isOwnedByOther('team-corrupt', 'legacy'),
      () => guard.assertAvailable('team-corrupt', 'legacy'),
      () => guard.assertAvailable('team-corrupt', 'v2', 'run_other'),
      () => guard.syncFromStore(),
      () => guard.listActive(),
    ]) {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(errorCodeOf(caught)).toBe('UNAVAILABLE');
    }
    failSelectSpy.mockRestore();

    // Unbind DB briefly to prove the in-memory fence was NEVER deleted during read errors!
    guard.bindDb(undefined);
    expect(guard.ownerOf('team-corrupt')).toMatchObject({
      teamId: 'team-corrupt',
      engine: 'v2',
      runId: 'run_protected_1',
      custodyState: 'stop_unconfirmed',
    });
    guard.bindDb(db);

    // 2. Malformed persisted JSON row (and structurally corrupt rows: invalid JSON, missing fields, mismatched teamId, bad custodyState):
    const corruptPayloads = [
      '{not-valid-json',
      JSON.stringify({ teamId: 'team-corrupt', engine: 'v2' }), // missing runId & acquiredAt
      JSON.stringify({ teamId: 'wrong-team', engine: 'v2', runId: 'run_protected_1', acquiredAt: new Date().toISOString() }),
      JSON.stringify({ teamId: 'team-corrupt', engine: 'v2', runId: 'run_protected_1', acquiredAt: new Date().toISOString(), custodyState: 'bogus' }),
    ];

    for (const badPayload of corruptPayloads) {
      db.rawDb
        .prepare('INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('team_engine_guard:team-corrupt', badPayload);

      for (const fn of [
        () => guard.ownerOf('team-corrupt'),
        () => guard.assertAvailable('team-corrupt', 'legacy'),
        () => guard.assertAvailable('team-corrupt', 'v2', 'run_other'),
        () => guard.syncFromStore(),
      ]) {
        let caught: unknown;
        try {
          fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        expect(errorCodeOf(caught)).toBe('UNAVAILABLE');
        expect((caught as Error).message).toMatch(/Corrupt persisted team engine fence/i);
      }
    }

    // Even after corrupt-row read errors, the pre-existing in-memory fence was NEVER deleted!
    guard.bindDb(undefined);
    expect(guard.ownerOf('team-corrupt')).toMatchObject({
      teamId: 'team-corrupt',
      engine: 'v2',
      runId: 'run_protected_1',
      custodyState: 'stop_unconfirmed',
    });
  });

  it('refuses acquire, markCustodyState, release, and releaseRun on a read-only SQLite DB while still enforcing persisted fences', () => {
    const { dbPath, db } = createTempDb('readonly');
    const writableGuard = new TeamEngineExclusionGuard({ db });
    writableGuard.acquire('team-ro', 'v2', 'run_ro_1', undefined, { custodyState: 'stop_unconfirmed', reason: 'persisted prior to RO' });
    db.close();

    const roDb = LatticeDb.open(dbPath, { readOnly: true });
    cleanups.push(() => roDb.close());
    expect(roDb.readOnly).toBe(true);

    const roGuard = new TeamEngineExclusionGuard({ db: roDb });

    // Reads hydrate persisted fences and block conflicting starts cleanly.
    expect(roGuard.ownerOf('team-ro')).toMatchObject({
      teamId: 'team-ro',
      engine: 'v2',
      runId: 'run_ro_1',
      custodyState: 'stop_unconfirmed',
    });
    expect(() => roGuard.assertAvailable('team-ro', 'legacy')).toThrow(/unconfirmed-stop orchestration v2 run/i);
    expect(() => roGuard.assertAvailable('team-ro', 'v2', 'run_ro_2')).toThrow(/already has an unconfirmed-stop v2 run/i);

    // Every mutating call MUST fail closed with FORBIDDEN — never claim safe persisted acquisition/release on read-only storage!
    for (const fn of [
      () => roGuard.acquire('team-ro-new', 'legacy', 'r0001'),
      () => roGuard.acquire('team-ro', 'v2', 'run_ro_1'),
      () => roGuard.markCustodyState('team-ro', 'v2', 'run_ro_1', 'active'),
      () => roGuard.release('team-ro', 'v2', 'run_ro_1'),
      () => roGuard.releaseRun('v2', 'run_ro_1'),
    ]) {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(errorCodeOf(caught)).toBe('FORBIDDEN');
      expect((caught as Error).message).toMatch(/read-only/i);
    }

    // No bogus in-memory fence created for 'team-ro-new', and 'team-ro' fence remains intact.
    expect(roGuard.ownerOf('team-ro-new')).toBeUndefined();
    expect(roGuard.ownerOf('team-ro')?.runId).toBe('run_ro_1');
  });

  it('keeps stop_unconfirmed v2 ownership fenced across restart against both legacy and competing v2 starts, then permits safe recovery and release once confirmed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-engine-guard-restart-'));
    tempDirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    let allowInterruptConfirm = false;
    const session: ManagedSessionLike = {
      id: 'sess-bb4-restart',
      title: 'BB4 Restart Worker',
      provider: 'codex',
      cwd: repoDir,
    };

    // Phase 1: Start v2 run, create an active dispatch, attempt stop while interrupt fails -> stop_unconfirmed persisted in SQLite.
    const guard1 = new TeamEngineExclusionGuard();
    const mgr1 = new NativeHostsManager({
      dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      ownerApprovalToken: () => 'bb4-owner-token',
    });
    mgr1.bindLiveOrchestrationDeps({
      engineGuard: guard1,
      getManaged: () => ({
        list: () => [session],
        send: async () => ({ id: 'act-bb4', delivery: 'acknowledged' }),
        interrupt: async () => {
          if (!allowInterruptConfirm) {
            throw new Error('simulated interrupt failure');
          }
          return { ok: true, confirmed: true, delivery: 'confirmed' };
        },
      }),
    });
    await mgr1.start();
    cleanups.push(() => mgr1.stop());

    const orch1 = mgr1.orchestrationV2!;
    syncManagedAgentsToRegistry({ db: orch1.db, wakeNegotiator: orch1.wakeNegotiator, sessions: [session] });
    const workerId = toPersistentAgentId(session.id);

    const run1 = orch1.runs.createRun({
      title: 'BB4 Unconfirmed Stop Run',
      projectId: 'proj_bb4',
      coordinatorAgentId: workerId,
      initialStatus: 'pending',
    });
    orch1.bindRunToTeam(run1.id, 'team-bb4-1');
    orch1.authorizeRunGrant(run1.id, {
      authorizedBy: 'owner',
      allowedAgentIds: [workerId],
      attachAgentIds: [workerId],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    orch1.attachExistingAgent(run1.id, { agentId: workerId, attachedBy: 'owner', worktreePath: repoDir });
    orch1.startRun(run1.id);

    const task1 = orch1.runs.createTask({
      runId: run1.id,
      projectId: 'proj_bb4',
      title: 'Active task',
      description: 'In-flight dispatch',
      assignedAgentId: workerId,
    });
    const execSessId = orch1.ensureExecutionSession(workerId, session);
    orch1.runs.createDispatch({
      runId: run1.id,
      taskId: task1.id,
      agentId: workerId,
      executionSessionId: execSessId,
      operationId: 'op_bb4_restart_1',
      resultState: 'dispatched',
    });

    const stop1 = await orch1.stopRun(run1.id, { reason: 'owner stop while interrupt fails' });
    expect(stop1.stopState).toBe('stop_unconfirmed');
    expect(guard1.ownerOf('team-bb4-1')).toMatchObject({
      teamId: 'team-bb4-1',
      engine: 'v2',
      runId: run1.id,
      custodyState: 'stop_unconfirmed',
    });
    await mgr1.stop();

    // Phase 2: Restart with brand-new guard + manager -> both conflicting legacy AND competing v2 starts MUST be refused!
    allowInterruptConfirm = true;
    let released = false;
    const guard2 = new TeamEngineExclusionGuard();
    const mgr2 = new NativeHostsManager({
      dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      ownerApprovalToken: () => 'bb4-owner-token',
    });
    mgr2.bindLiveOrchestrationDeps({
      engineGuard: guard2,
      getManaged: () => ({
        list: () => [released ? { ...session, execution: 'idle' } : session],
        send: async () => ({ id: 'act-bb4-2', delivery: 'acknowledged' }),
        interrupt: async () => ({ ok: true, confirmed: true, delivery: 'confirmed' }),
      }),
    });
    await mgr2.start();
    cleanups.push(() => mgr2.stop());

    const orch2 = mgr2.orchestrationV2!;
    expect(guard2.ownerOf('team-bb4-1')).toMatchObject({
      teamId: 'team-bb4-1',
      engine: 'v2',
      runId: run1.id,
      custodyState: 'stop_unconfirmed',
    });
    expect(() => guard2.assertAvailable('team-bb4-1', 'legacy')).toThrow(/unconfirmed-stop orchestration v2 run/i);

    const competingV2 = orch2.runs.createRun({
      title: 'Competing v2 Run',
      projectId: 'proj_bb4',
      coordinatorAgentId: workerId,
      initialStatus: 'pending',
    });
    orch2.bindRunToTeam(competingV2.id, 'team-bb4-1');
    orch2.authorizeRunGrant(competingV2.id, {
      authorizedBy: 'owner',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(() => orch2.startRun(competingV2.id)).toThrowError(OrchestrationV2FacadeError);

    // The interrupt receipt alone cannot attest that the session is quiescent.
    expect((await orch2.stopRun(run1.id)).stopState).toBe('stop_unconfirmed');
    expect(guard2.ownerOf('team-bb4-1')?.runId).toBe(run1.id);
    expect(() => orch2.startRun(competingV2.id)).toThrowError(OrchestrationV2FacadeError);

    // Phase 3: the same receipt and positive release evidence now allow a new run.
    released = true;
    const stop2 = await orch2.stopRun(run1.id, { reason: 'confirmed recovery stop after restart' });
    expect(stop2.stopState).toBe('stopped');
    expect(guard2.ownerOf('team-bb4-1')).toBeUndefined();

    // Now legacy or a fresh v2 run can safely acquire the team!
    const startedCompeting = orch2.startRun(competingV2.id);
    expect(startedCompeting.status).toBe('running');
    expect(guard2.ownerOf('team-bb4-1')).toMatchObject({
      teamId: 'team-bb4-1',
      engine: 'v2',
      runId: competingV2.id,
      custodyState: 'active',
    });
  });

  it('supports default-OFF legacy Team Run lifecycle with zero lockout when no v2 fence exists, AND blocks legacy start when a persisted v2 fence remains after orchestrationV2 is disabled', async () => {
    // Part A: Pure default-OFF (`orchestrationV2: false`, `shadowDb: false`) full app context + legacy Team Run lifecycle!
    const { config: defaultOffConfig, root: defaultOffRoot } = testConfig();
    tempDirs.push(defaultOffRoot);
    const defaultOffCtx = createContext(defaultOffConfig, {
      seedReal: false,
      nativeHostFlags: { orchestrationV2: false, shadowDb: false },
    });
    standInAgentPlaces(defaultOffCtx);
    await defaultOffCtx.nativeHosts!.start();
    cleanups.push(async () => {
      await defaultOffCtx.rooms?.stop();
      await defaultOffCtx.orchestration.stop();
      await defaultOffCtx.agents.managed?.shutdown();
      await defaultOffCtx.nativeHosts?.stop();
      await defaultOffCtx.providers.runner.shutdown();
    });

    const m1 = defaultOffCtx.agents.managed!.create({
      idempotencyKey: 'bb4-default-off-agent',
      provider: 'codex',
      title: 'Default-OFF Worker',
      config: { model: 'standin-model', role: 'review', policy: 'review', access: 'restricted', network: 'off', trustRuntime: true },
    });
    const teamOffSnap = defaultOffCtx.rooms.teams.create({
      idempotencyKey: 'bb4-default-off-team',
      name: 'Default-OFF Legacy Team',
      objective: 'Verify zero blanket lockout when orchestrationV2 is OFF',
      participants: [{ sessionId: m1.id, handle: 'worker', role: 'Reviewer' }],
      isolation: 'shared',
    });
    const startedOff = defaultOffCtx.rooms.teams.startRun(teamOffSnap.team.id, { key: 'bb4-off-run-1' });
    expect(startedOff.team.run?.state).toBe('running');
    const pausedOff = defaultOffCtx.rooms.teams.pauseRun(teamOffSnap.team.id);
    expect(pausedOff.team.run?.state).toBe('paused');
    const resumedOff = defaultOffCtx.rooms.teams.resumeRun(teamOffSnap.team.id);
    expect(resumedOff.team.run?.state).toBe('running');
    const stoppedOff = defaultOffCtx.rooms.teams.stopRun(teamOffSnap.team.id);
    expect(stoppedOff.team.run?.state).toBe('stopped');

    // Part B: v2 enabled -> persists active/stop_unconfirmed fence for Team A, zero fence for Team B -> restart with orchestrationV2 DISABLED (`orchestrationV2: false`, `shadowDb: true`)!
    const { config: v2ThenOffConfig, root: v2ThenOffRoot } = testConfig();
    tempDirs.push(v2ThenOffRoot);

    const ctxWithV2 = createContext(v2ThenOffConfig, {
      seedReal: false,
      nativeHostFlags: { orchestrationV2: true, shadowDb: true },
    });
    standInAgentPlaces(ctxWithV2);
    await ctxWithV2.nativeHosts!.start();
    let ctxWithV2Stopped = false;
    const stopCtxWithV2 = async () => {
      if (ctxWithV2Stopped) return;
      ctxWithV2Stopped = true;
      await ctxWithV2.rooms?.stop();
      await ctxWithV2.orchestration.stop();
      await ctxWithV2.agents.managed?.shutdown();
      await ctxWithV2.nativeHosts?.stop();
      await ctxWithV2.providers.runner.shutdown();
    };
    cleanups.push(stopCtxWithV2);

    const memberA = ctxWithV2.agents.managed!.create({
      idempotencyKey: 'bb4-member-a',
      provider: 'codex',
      title: 'Team A Member',
      config: { model: 'standin-model', role: 'review', policy: 'review', access: 'restricted', network: 'off', trustRuntime: true },
    });
    const memberB = ctxWithV2.agents.managed!.create({
      idempotencyKey: 'bb4-member-b',
      provider: 'codex',
      title: 'Team B Member',
      config: { model: 'standin-model', role: 'review', policy: 'review', access: 'restricted', network: 'off', trustRuntime: true },
    });
    const teamA = ctxWithV2.rooms.teams.create({
      idempotencyKey: 'bb4-team-a-fenced',
      name: 'Team A (Persisted V2 Fence)',
      objective: 'Has persisted v2 fence',
      participants: [{ sessionId: memberA.id, handle: 'alpha', role: 'Reviewer' }],
      isolation: 'shared',
    });
    const teamB = ctxWithV2.rooms.teams.create({
      idempotencyKey: 'bb4-team-b-clean',
      name: 'Team B (Clean Legacy)',
      objective: 'No v2 fence ever persisted',
      participants: [{ sessionId: memberB.id, handle: 'beta', role: 'Reviewer' }],
      isolation: 'shared',
    });

    // Persist an unconfirmed-stop v2 fence on Team A through orchestrationV2.
    const orch = ctxWithV2.nativeHosts!.orchestrationV2!;
    const v2Run = orch.runs.createRun({
      title: 'Persisted V2 Fence Before Disable',
      projectId: 'proj_bb4_disable',
      coordinatorAgentId: toPersistentAgentId(memberA.id),
      initialStatus: 'pending',
    });
    orch.bindRunToTeam(v2Run.id, teamA.team.id);
    orch.authorizeRunGrant(v2Run.id, {
      authorizedBy: 'owner',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    orch.startRun(v2Run.id);
    // Simulate stop_unconfirmed fence persisted in SQLite metadata before v2 is disabled.
    ctxWithV2.nativeHosts!.persistence!.db.rawDb
      .prepare('INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(
        `team_engine_guard:${teamA.team.id}`,
        JSON.stringify({
          teamId: teamA.team.id,
          engine: 'v2',
          runId: v2Run.id,
          acquiredAt: new Date().toISOString(),
          custodyState: 'stop_unconfirmed',
          reason: 'v2 stop unconfirmed prior to disabling orchestrationV2',
        }),
      );

    await stopCtxWithV2();

    // Now restart on the SAME dataDir with `orchestrationV2: false` (`manager.ts:1148` binds engineGuard to SQLite)!
    const ctxAfterDisable = createContext(v2ThenOffConfig, {
      seedReal: false,
      nativeHostFlags: { orchestrationV2: false, shadowDb: true },
    });
    standInAgentPlaces(ctxAfterDisable);
    await ctxAfterDisable.nativeHosts!.start();
    cleanups.push(async () => {
      await ctxAfterDisable.rooms?.stop();
      await ctxAfterDisable.orchestration.stop();
      await ctxAfterDisable.agents.managed?.shutdown();
      await ctxAfterDisable.nativeHosts?.stop();
      await ctxAfterDisable.providers.runner.shutdown();
    });

    expect(ctxAfterDisable.nativeHosts!.orchestrationV2).toBeUndefined();

    // 1. Team B (no persisted v2 fence) starts, runs, and stops cleanly on legacy TeamService with ZERO lockout!
    const teamBStarted = ctxAfterDisable.rooms.teams.startRun(teamB.team.id, { key: 'bb4-teamb-run-1' });
    expect(teamBStarted.team.run?.state).toBe('running');
    const teamBStopped = ctxAfterDisable.rooms.teams.stopRun(teamB.team.id);
    expect(teamBStopped.team.run?.state).toBe('stopped');

    // 2. Team A (retained persisted v2 fence) REFUSES conflicting legacy start with CONFLICT and leaves team.run unmutated!
    let teamAErr: unknown;
    try {
      ctxAfterDisable.rooms.teams.startRun(teamA.team.id, { key: 'bb4-teama-blocked-1' });
    } catch (err) {
      teamAErr = err;
    }
    expect(teamAErr).toBeInstanceOf(Error);
    expect(errorCodeOf(teamAErr)).toBe('CONFLICT');
    expect((teamAErr as Error).message).toMatch(/unconfirmed-stop orchestration v2 run/i);
    expect(ctxAfterDisable.rooms.teams.team(teamA.team.id).run).toBeUndefined();

    // 3. If SQLite write fails during legacy acquire on Team B, teams.startRun fails closed AND does NOT commit team.run!
    const liveDb = ctxAfterDisable.nativeHosts!.persistence!.db;
    const rawPrepare = liveDb.rawDb.prepare.bind(liveDb.rawDb);
    const failLegacyAcquire = vi.spyOn(liveDb.rawDb, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO metadata')) {
        return {
          run: () => {
            throw new Error('simulated SQLITE_READONLY on legacy acquire');
          },
        } as never;
      }
      return rawPrepare(sql);
    });
    let legacyWriteErr: unknown;
    try {
      ctxAfterDisable.rooms.teams.startRun(teamB.team.id, { key: 'bb4-teamb-write-fail' });
    } catch (err) {
      legacyWriteErr = err;
    }
    failLegacyAcquire.mockRestore();
    expect(legacyWriteErr).toBeInstanceOf(Error);
    expect(errorCodeOf(legacyWriteErr)).toBe('UNAVAILABLE');
    // Crucial: team.run must NOT have been mutated to 'running' when guard persistence failed!
    expect(ctxAfterDisable.rooms.teams.team(teamB.team.id).run?.state).toBe('stopped');
  }, 60_000);
});
