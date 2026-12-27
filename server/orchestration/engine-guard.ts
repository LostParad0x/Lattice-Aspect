import type { LatticeDb } from '../db/lattice-db.js';
import { coded } from '../lib/http.js';

export type TeamEngineKind = 'legacy' | 'v2';
export type TeamEngineCustodyState = 'active' | 'stop_unconfirmed';

export interface TeamEngineOwnership {
  readonly teamId: string;
  readonly engine: TeamEngineKind;
  readonly runId: string;
  readonly acquiredAt: string;
  readonly custodyState?: TeamEngineCustodyState;
  readonly reason?: string;
}

export interface TeamEngineExclusionGuardOptions {
  readonly db?: LatticeDb;
  readonly getDb?: () => LatticeDb | undefined;
}

const META_ENGINE_GUARD_PREFIX = 'team_engine_guard:';

type PersistedReadResult =
  | { readonly kind: 'present'; readonly record: TeamEngineOwnership }
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly reason: string };

function parsePersistedOwnership(
  raw: string,
  expectedTeamId?: string,
): { readonly ok: true; readonly record: TeamEngineOwnership } | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      reason: `Malformed JSON in persisted team engine fence: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'Persisted team engine fence is not a JSON object.' };
  }
  const obj = parsed as Record<string, unknown>;
  const teamId = typeof obj.teamId === 'string' ? obj.teamId.trim() : '';
  const engine = obj.engine === 'legacy' || obj.engine === 'v2' ? obj.engine : undefined;
  const runId = typeof obj.runId === 'string' ? obj.runId.trim() : '';
  const acquiredAt = typeof obj.acquiredAt === 'string' ? obj.acquiredAt.trim() : '';
  if (!teamId || !engine || !runId || !acquiredAt) {
    return { ok: false, reason: 'Persisted team engine fence is missing required fields (teamId, engine, runId, acquiredAt).' };
  }
  if (expectedTeamId !== undefined && teamId !== expectedTeamId) {
    return { ok: false, reason: `Persisted team engine fence teamId (${teamId}) does not match key (${expectedTeamId}).` };
  }
  if (obj.custodyState !== undefined && obj.custodyState !== 'active' && obj.custodyState !== 'stop_unconfirmed') {
    return { ok: false, reason: `Persisted team engine fence has invalid custodyState: ${String(obj.custodyState)}.` };
  }
  const custodyState = obj.custodyState;
  if (obj.reason !== undefined && typeof obj.reason !== 'string') {
    return { ok: false, reason: 'Persisted team engine fence has non-string reason.' };
  }
  const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : undefined;
  return {
    ok: true,
    record: {
      teamId,
      engine,
      runId,
      acquiredAt,
      ...(custodyState ? { custodyState } : {}),
      ...(reason ? { reason } : {}),
    },
  };
}

/**
 * Single-engine mutual exclusion guard between legacy `TeamService` (`server/orchestration/teams.ts`)
 * and orchestration v2 (`server/orchestration/v2/*`).
 *
 * Guarantees Must-Hold #7: at most ONE orchestration engine may act on a given `teamId` at a time.
 * When backed by `LatticeDb`, persists ownership fences in SQLite `metadata` under
 * `'team_engine_guard:<teamId>'` (zero new migration) so active and `stop_unconfirmed` fences
 * survive process restarts cleanly.
 *
 * Fail-closed durability contract (BB-4):
 * - Distinguishes proven-absent SQLite rows from DB read errors and malformed/corrupt rows.
 * - Never swallows read, write, or delete errors, never drops an in-memory fence on read/delete error,
 *   and refuses mutations (`acquire`, `markCustodyState`, `release`, `releaseRun`) on read-only DBs.
 */
export class TeamEngineExclusionGuard {
  private readonly owners = new Map<string, TeamEngineOwnership>();
  private getDb?: () => LatticeDb | undefined;

  constructor(options: TeamEngineExclusionGuardOptions = {}) {
    this.getDb = options.getDb ?? (options.db ? () => options.db : undefined);
    if (this.getDb) {
      this.syncFromStore();
    }
  }

  private resolveDb(): LatticeDb | undefined {
    return this.getDb?.();
  }

  private isDbClosed(db: LatticeDb): boolean {
    if (!db.rawDb) return true;
    return 'isOpen' in db.rawDb && (db.rawDb as { isOpen?: boolean }).isOpen === false;
  }

  private assertWritableDb(db: LatticeDb, operation: string): void {
    if (db.readOnly) {
      throw coded(
        `Team engine guard backing store is read-only; refusing ${operation} without durable persistence.`,
        'FORBIDDEN',
      );
    }
    if (this.isDbClosed(db)) {
      throw coded(
        `Team engine guard backing store is unavailable; refusing ${operation} without durable persistence.`,
        'UNAVAILABLE',
      );
    }
  }

  private readPersisted(db: LatticeDb, teamId: string): PersistedReadResult {
    if (this.isDbClosed(db)) {
      return { kind: 'error', reason: 'Team engine guard backing store is closed or unavailable.' };
    }
    let row: { value?: unknown } | undefined;
    try {
      row = db.rawDb
        .prepare('SELECT value FROM metadata WHERE key = ?')
        .get(`${META_ENGINE_GUARD_PREFIX}${teamId}`) as { value?: unknown } | undefined;
    } catch (err) {
      return {
        kind: 'error',
        reason: `Failed to read persisted team engine fence for ${teamId}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (row === undefined) {
      return { kind: 'absent' };
    }
    if (typeof row.value !== 'string') {
      return {
        kind: 'error',
        reason: `Persisted team engine fence for ${teamId} has non-string value.`,
      };
    }
    const parsed = parsePersistedOwnership(row.value, teamId);
    if (!parsed.ok) {
      return { kind: 'error', reason: `Corrupt persisted team engine fence for ${teamId}: ${parsed.reason}` };
    }
    return { kind: 'present', record: parsed.record };
  }

  private writePersisted(db: LatticeDb, record: TeamEngineOwnership): void {
    this.assertWritableDb(db, `persisting fence for team ${record.teamId}`);
    try {
      db.rawDb
        .prepare(
          `INSERT INTO metadata(key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(`${META_ENGINE_GUARD_PREFIX}${record.teamId}`, JSON.stringify(record));
    } catch (err) {
      throw coded(
        `Failed to persist team engine fence for ${record.teamId}: ${err instanceof Error ? err.message : String(err)}`,
        'UNAVAILABLE',
      );
    }
  }

  private deletePersisted(db: LatticeDb, teamId: string): void {
    this.assertWritableDb(db, `releasing fence for team ${teamId}`);
    try {
      db.rawDb
        .prepare('DELETE FROM metadata WHERE key = ?')
        .run(`${META_ENGINE_GUARD_PREFIX}${teamId}`);
    } catch (err) {
      throw coded(
        `Failed to delete persisted team engine fence for ${teamId}: ${err instanceof Error ? err.message : String(err)}`,
        'UNAVAILABLE',
      );
    }
  }

  /**
   * Attaches (or replaces) the SQLite backing store for durable team-engine fences.
   * Hydrates persisted fences from SQLite and flushes any in-memory fences not yet persisted.
   */
  bindDb(dbOrGetter: LatticeDb | (() => LatticeDb | undefined) | undefined): void {
    if (!dbOrGetter) {
      this.getDb = undefined;
      return;
    }
    this.getDb = typeof dbOrGetter === 'function' ? dbOrGetter : () => dbOrGetter;
    const db = this.resolveDb();
    if (!db) return;

    const preExistingMemory = [...this.owners.values()];
    this.syncFromStore();
    for (const mem of preExistingMemory) {
      if (!this.owners.has(mem.teamId)) {
        if (db.readOnly) {
          this.owners.set(mem.teamId, mem);
        } else {
          this.writePersisted(db, mem);
          this.owners.set(mem.teamId, mem);
        }
      }
    }
  }

  /** Synchronizes in-memory cache with persisted `metadata` rows (`team_engine_guard:*`). Fails closed on read/parse error. */
  syncFromStore(): void {
    const db = this.resolveDb();
    if (!db) return;
    if (this.isDbClosed(db)) {
      throw coded('Team engine guard backing store is closed or unavailable.', 'UNAVAILABLE');
    }
    let rows: Array<{ key?: unknown; value?: unknown }>;
    try {
      rows = db.rawDb
        .prepare("SELECT key, value FROM metadata WHERE key LIKE 'team_engine_guard:%'")
        .all() as Array<{ key?: unknown; value?: unknown }>;
    } catch (err) {
      throw coded(
        `Failed to sync persisted team engine fences: ${err instanceof Error ? err.message : String(err)}`,
        'UNAVAILABLE',
      );
    }
    const persistedByTeam = new Map<string, TeamEngineOwnership>();
    for (const row of rows) {
      if (typeof row.key !== 'string' || !row.key.startsWith(META_ENGINE_GUARD_PREFIX)) {
        throw coded('Persisted team engine fence row has an invalid metadata key.', 'UNAVAILABLE');
      }
      const keyTeamId = row.key.slice(META_ENGINE_GUARD_PREFIX.length).trim();
      if (!keyTeamId) {
        throw coded(`Persisted team engine fence row has an empty teamId key: ${row.key}`, 'UNAVAILABLE');
      }
      if (typeof row.value !== 'string') {
        throw coded(`Persisted team engine fence for ${keyTeamId} has a non-string value.`, 'UNAVAILABLE');
      }
      const parsed = parsePersistedOwnership(row.value, keyTeamId);
      if (!parsed.ok) {
        throw coded(`Corrupt persisted team engine fence for ${keyTeamId}: ${parsed.reason}`, 'UNAVAILABLE');
      }
      persistedByTeam.set(parsed.record.teamId, parsed.record);
    }
    if (!db.readOnly) {
      this.owners.clear();
      for (const [teamId, entry] of persistedByTeam.entries()) {
        this.owners.set(teamId, entry);
      }
    } else {
      for (const [teamId, entry] of persistedByTeam.entries()) {
        this.owners.set(teamId, entry);
      }
    }
  }

  ownerOf(teamId: string): TeamEngineOwnership | undefined {
    const key = teamId.trim();
    if (!key) return undefined;
    const db = this.resolveDb();
    if (db) {
      const persisted = this.readPersisted(db, key);
      if (persisted.kind === 'error') {
        // Fail closed: retain any existing in-memory fence and refuse to treat read/parse errors as absent.
        throw coded(persisted.reason, 'UNAVAILABLE');
      }
      if (persisted.kind === 'present') {
        this.owners.set(key, persisted.record);
        return persisted.record;
      }
      if (!db.readOnly) {
        this.owners.delete(key);
        return undefined;
      }
      return this.owners.get(key);
    }
    return this.owners.get(key);
  }

  isOwnedByOther(teamId: string, engine: TeamEngineKind): boolean {
    const current = this.ownerOf(teamId);
    return current !== undefined && current.engine !== engine;
  }

  assertAvailable(teamId: string, engine: TeamEngineKind, runId?: string): void {
    const key = teamId.trim();
    if (!key) return;
    const current = this.ownerOf(key);
    if (!current) return;
    const custodyQualifier = current.custodyState === 'stop_unconfirmed'
      ? 'an unconfirmed-stop '
      : 'an active ';
    if (current.engine !== engine) {
      const otherLabel = current.engine === 'legacy' ? 'legacy Team Run' : 'orchestration v2 run';
      const selfLabel = engine === 'legacy' ? 'a legacy Team Run' : 'an orchestration v2 run';
      throw coded(
        `Team ${key} already has ${custodyQualifier}${otherLabel} (${current.runId}); confirm it is stopped before starting ${selfLabel} on the same team.`,
        'CONFLICT',
      );
    }
    if (runId !== undefined && current.runId !== runId) {
      throw coded(
        `Team ${key} already has ${custodyQualifier}${engine} run (${current.runId}); confirm it is stopped before starting ${runId}.`,
        'CONFLICT',
      );
    }
  }

  acquire(
    teamId: string,
    engine: TeamEngineKind,
    runId: string,
    nowIso = new Date().toISOString(),
    options: { readonly custodyState?: TeamEngineCustodyState; readonly reason?: string } = {},
  ): TeamEngineOwnership {
    const key = teamId.trim();
    const trimmedRunId = runId.trim();
    const db = this.resolveDb();
    if (db) {
      this.assertWritableDb(db, `acquiring fence for team ${key}`);
    }
    this.assertAvailable(key, engine, trimmedRunId);
    const existing = this.ownerOf(key);
    const custodyState = options.custodyState ?? existing?.custodyState ?? 'active';
    const reason = options.reason ?? existing?.reason;
    if (
      existing
      && existing.engine === engine
      && existing.runId === trimmedRunId
      && existing.custodyState === custodyState
      && existing.reason === reason
    ) {
      return existing;
    }
    const record: TeamEngineOwnership = {
      teamId: key,
      engine,
      runId: trimmedRunId,
      acquiredAt: existing?.acquiredAt ?? nowIso,
      custodyState,
      ...(reason ? { reason } : {}),
    };
    if (db) {
      this.writePersisted(db, record);
    }
    this.owners.set(key, record);
    return record;
  }

  /**
   * Updates or records the custody state (`'active'` vs `'stop_unconfirmed'`) for a team fence
   * owned by `(engine, runId)`. Never overwrites another engine's or another run's fence.
   */
  markCustodyState(
    teamId: string,
    engine: TeamEngineKind,
    runId: string,
    custodyState: TeamEngineCustodyState,
    reason?: string,
    nowIso = new Date().toISOString(),
  ): TeamEngineOwnership | undefined {
    const key = teamId.trim();
    const trimmedRunId = runId.trim();
    if (!key || !trimmedRunId) return undefined;
    const db = this.resolveDb();
    if (db) {
      this.assertWritableDb(db, `updating custody state for team ${key}`);
    }
    const current = this.ownerOf(key);
    if (current && (current.engine !== engine || current.runId !== trimmedRunId)) {
      return undefined;
    }
    const record: TeamEngineOwnership = {
      teamId: key,
      engine,
      runId: trimmedRunId,
      acquiredAt: current?.acquiredAt ?? nowIso,
      custodyState,
      ...(reason?.trim() ? { reason: reason.trim().slice(0, 300) } : {}),
    };
    if (db) {
      this.writePersisted(db, record);
    }
    this.owners.set(key, record);
    return record;
  }

  release(teamId: string, engine: TeamEngineKind, runId?: string): boolean {
    const key = teamId.trim();
    if (!key) return false;
    const db = this.resolveDb();
    if (db) {
      this.assertWritableDb(db, `releasing fence for team ${key}`);
    }
    const current = this.ownerOf(key);
    if (!current || current.engine !== engine) return false;
    if (runId !== undefined && current.runId !== runId.trim()) return false;
    if (db) {
      this.deletePersisted(db, key);
    }
    this.owners.delete(key);
    return true;
  }

  releaseRun(engine: TeamEngineKind, runId: string): string[] {
    const trimmedRunId = runId.trim();
    const db = this.resolveDb();
    if (db) {
      this.assertWritableDb(db, `releasing fences for run ${trimmedRunId}`);
    }
    this.syncFromStore();
    const releasedTeams: string[] = [];
    for (const [teamId, entry] of [...this.owners.entries()]) {
      if (entry.engine === engine && entry.runId === trimmedRunId) {
        if (db) {
          this.deletePersisted(db, teamId);
        }
        this.owners.delete(teamId);
        releasedTeams.push(teamId);
      }
    }
    return releasedTeams;
  }

  listActive(): TeamEngineOwnership[] {
    this.syncFromStore();
    return [...this.owners.values()];
  }
}
