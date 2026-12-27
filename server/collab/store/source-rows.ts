import type { ProjectDatabase } from './database.js';
import { CollabStoreError } from './paths.js';

/**
 * Source proposals as one device holds them (package 4D, an addition to package 1C's store; nothing existing changed): one
 * row per proposal (its revisions, reviews and threads), one per revision's file list, the accepted revision with the
 * history of how it was reached, the review policy, the place read to in the log or copy, and the integration journal.
 *
 * Like the room's rows (room-rows.ts) the tables are made here with IF NOT EXISTS when a writable store is opened with
 * this part, not by a migration: the rows are derived from the log (the host rebuilds them from it), so an older build
 * that keeps writing the project's log loses nothing here. The one row that is not derived is the integration journal
 * (`journal`): it records an integration in progress on the host so a restart finishes it or undoes it; it lives in the
 * same database so it is written with SQLite's full durability.
 */

/** A row larger than this is not kept (bodies are bounded far below it; this guards the store against a hostile host). */
export const SOURCE_ROW_BYTES = 1024 * 1024;
export const SOURCE_ROWS_MAX = 50_000;

const SCHEMA = `CREATE TABLE IF NOT EXISTS source_rows (
    id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 300),
    pos INTEGER NOT NULL CHECK (pos >= 1),
    body TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS source_rows_pos ON source_rows (pos);
  CREATE TABLE IF NOT EXISTS source_state (key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 100), value TEXT NOT NULL);`;

export class SourceRows {
  private readonly database: ProjectDatabase;
  readonly present: boolean;

  constructor(database: ProjectDatabase) {
    this.database = database;
    if (!database.readOnly && !database.isClosed) {
      database.db.exec(SCHEMA);
      this.present = true;
    } else {
      const t = database.isClosed ? undefined : database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'source_rows'").get();
      this.present = !!t;
    }
  }

  get readOnly(): boolean { return this.database.readOnly; }

  transaction<T>(fn: () => T): T {
    return this.database.transaction(fn);
  }

  get<T>(id: string): T | null {
    if (!this.present) return null;
    const r = this.database.db.prepare('SELECT body FROM source_rows WHERE id = ?').get(id) as { body: string } | undefined;
    return r ? JSON.parse(r.body) as T : null;
  }

  /** Writes a row; a new one takes the next position on this device. Call inside `transaction`. */
  put(id: string, value: unknown): void {
    const body = JSON.stringify(value);
    if (Buffer.byteLength(body, 'utf8') > SOURCE_ROW_BYTES) throw new CollabStoreError('too-large', 'A source record is too large to keep.');
    const db = this.database.db;
    const had = db.prepare('SELECT pos FROM source_rows WHERE id = ?').get(id) as { pos: number } | undefined;
    if (had) { db.prepare('UPDATE source_rows SET body = ? WHERE id = ?').run(body, id); return; }
    const n = Number((db.prepare('SELECT COUNT(*) AS n FROM source_rows').get() as { n: number }).n);
    if (n >= SOURCE_ROWS_MAX) throw new CollabStoreError('too-large', 'This device keeps no more source records for the project.');
    const pos = Number((db.prepare('SELECT COALESCE(MAX(pos), 0) + 1 AS p FROM source_rows').get() as { p: number }).p);
    db.prepare('INSERT INTO source_rows (id, pos, body) VALUES (?, ?, ?)').run(id, pos, body);
  }

  /** Rows whose id starts with `prefix`, in position order after `afterPos`, at most `limit`. */
  list<T>(prefix: string, afterPos: number, limit: number): Array<{ id: string; pos: number; value: T }> {
    if (!this.present) return [];
    const rows = this.database.db.prepare('SELECT id, pos, body FROM source_rows WHERE pos > ? AND substr(id, 1, ?) = ? ORDER BY pos LIMIT ?')
      .all(afterPos, prefix.length, prefix, limit) as Array<{ id: string; pos: number; body: string }>;
    return rows.map((r) => ({ id: r.id, pos: Number(r.pos), value: JSON.parse(r.body) as T }));
  }

  state(key: string): string | null {
    if (!this.present) return null;
    return (this.database.db.prepare('SELECT value FROM source_state WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  /** Call inside `transaction`, or alone (then it is its own transaction). */
  setState(key: string, value: string | null, own = false): void {
    const run = () => {
      if (value === null) this.database.db.prepare('DELETE FROM source_state WHERE key = ?').run(key);
      else this.database.db.prepare('INSERT INTO source_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    };
    if (own) this.database.transaction(run); else run();
  }
}
