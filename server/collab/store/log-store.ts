import type { LogEvent } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import type { CollabLogStore, LoadedLog, LogWrite, StoredOutcome } from '../core/store.js';
import { ProjectDatabase, type OpenOptions } from './database.js';

/**
 * The project log's storage on SQLite (docs/collab/ARCHITECTURE.md, decisions 2 and 10; package 1C): exactly the
 * `CollabLogStore` contract of server/collab/core/store.ts, which `MemoryLogStore` also keeps. The contract suite
 * (__tests__/log-store-contract.test.ts) runs the same tests on both, so the two cannot drift.
 *
 * How each invariant is kept here:
 * - `commit` writes the event and its outcome in one `BEGIN IMMEDIATE` transaction, so after a crash either both rows are
 *   there or neither is; the sequence check and the duplicate-key check run inside it. A retry of the command finds the
 *   outcome with `readOutcome` and is answered from it, never run again.
 * - Sequences are contiguous from 1: an event is taken only when its seq is one past the last stored.
 * - `compact` writes the snapshot, raises the deduplication floor (never lowers it) and drops only outcomes whose basis is
 *   below the floor, in one transaction: a command whose outcome is gone is always recognisable as too old (A29).
 * - Events are never dropped (they are the truth); the snapshot is a cache the log may ignore and replay past.
 * - Rows are written as JSON and parsed on the way out, so callers always get copies.
 */
export class SqliteLogStore implements CollabLogStore {
  readonly database: ProjectDatabase;

  constructor(database: ProjectDatabase) {
    this.database = database;
  }

  /** Opens the database of `projectId` under `root` and its log, for a caller that needs only the log (the crash test). */
  static open(root: string, projectId: string, o: OpenOptions = {}): SqliteLogStore {
    return new SqliteLogStore(ProjectDatabase.open(root, projectId, o));
  }

  private get db() { return this.database.db; }

  load(): LoadedLog {
    const row = this.db.prepare('SELECT body FROM snapshots WHERE id = 1').get() as { body: string } | undefined;
    return { snapshot: row ? (JSON.parse(row.body) as ProjectState) : null, dedupFloorSeq: this.floor() };
  }

  readEvents(afterSeq: number, limit: number): LogEvent[] {
    if (!(limit > 0)) return [];
    const n = Number.isFinite(limit) ? Math.floor(limit) : -1;
    const rows = this.db.prepare('SELECT body FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(Math.max(0, Math.floor(afterSeq)), n) as Array<{ body: string }>;
    return rows.map((r) => JSON.parse(r.body) as LogEvent);
  }

  readOutcome(commandKey: string): StoredOutcome | null {
    const row = this.db.prepare('SELECT body FROM outcomes WHERE command_key = ?').get(commandKey) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as StoredOutcome) : null;
  }

  commit(write: LogWrite): void {
    const { outcome, event } = write;
    this.database.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM outcomes WHERE command_key = ?').get(outcome.commandKey)) throw new Error('an outcome is already stored under this key');
      if (event) {
        if (event.seq !== this.lastSeq() + 1) throw new Error('events are appended in sequence');
        this.db.prepare('INSERT INTO events (seq, hash, type, command_key, body) VALUES (?, ?, ?, ?, ?)').run(event.seq, event.hash, event.type, event.commandKey, JSON.stringify(event));
      }
      this.database.faults.beforeOutcome?.();
      this.db.prepare('INSERT INTO outcomes (command_key, command_hash, basis_seq, status, seq, body) VALUES (?, ?, ?, ?, ?, ?)')
        .run(outcome.commandKey, outcome.commandHash, outcome.basisSeq, outcome.outcome.status, event ? event.seq : null, JSON.stringify(outcome));
    });
  }

  saveSnapshot(state: ProjectState): void {
    this.database.transaction(() => this.writeSnapshot(state));
  }

  compact(state: ProjectState, floorSeq: number): void {
    this.database.transaction(() => {
      this.writeSnapshot(state);
      const floor = Math.max(this.floor(), floorSeq);
      this.db.prepare("UPDATE meta SET value = ? WHERE key = 'dedupFloor'").run(String(floor));
      this.db.prepare('DELETE FROM outcomes WHERE basis_seq < ?').run(floor);
    });
  }

  /** Package 7A: stored outcomes in key order after `afterKey`, for a move to hand the deduplication state over. */
  listOutcomes(afterKey: string, limit: number): StoredOutcome[] {
    if (!(limit > 0)) return [];
    const rows = this.db.prepare('SELECT body FROM outcomes WHERE command_key > ? ORDER BY command_key LIMIT ?').all(afterKey, Math.floor(limit)) as Array<{ body: string }>;
    return rows.map((r) => JSON.parse(r.body) as StoredOutcome);
  }

  floorSeq(): number { return this.floor(); }

  /** The newest sequence stored, 0 for an empty log. */
  lastSeq(): number {
    return Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events').get() as { n: number }).n);
  }

  get eventCount(): number { return Number((this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n); }
  get outcomeCount(): number { return Number((this.db.prepare('SELECT COUNT(*) AS n FROM outcomes').get() as { n: number }).n); }

  close(): void { this.database.close(); }

  private floor(): number {
    return Number(this.database.meta('dedupFloor') ?? 0);
  }

  private writeSnapshot(state: ProjectState): void {
    this.db.prepare('INSERT INTO snapshots (id, head_seq, body) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET head_seq = excluded.head_seq, body = excluded.body')
      .run(state.head.seq, JSON.stringify(state));
  }
}
