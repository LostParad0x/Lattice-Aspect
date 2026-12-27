import type { ProjectDatabase } from './database.js';
import { CollabStoreError } from './paths.js';

/**
 * Artifacts, shared issues and evidence as one device holds them (package 3C, an addition to package 1C's store; nothing
 * existing changed), each as the latest projected events left it, in an order kept on this device (`pos`: the order the
 * log's events were applied in, so the project's sequence, never a clock). It is derived: the log is the truth.
 *
 * The tables are made with IF NOT EXISTS when a writable store is opened with this part, as the room's rows are (3B.md,
 * "Departures"): a cache another build never reads, so no migration makes older builds open the project read-only. A
 * read-only database without them reads as empty. Every row is in one scope; `deleteOutside` removes those of scopes
 * this device's person no longer holds. `work_state` also keeps this device's own facts (where a follow reached, uploads
 * confirmed by the host, the link from a shared issue to a local one), which never leave the device.
 */

export const WORK_ROW_KINDS = ['artifact', 'comment', 'issue', 'evidence'] as const;
export type WorkRowKind = (typeof WORK_ROW_KINDS)[number];

export interface WorkRow {
  kind: WorkRowKind;
  id: string;
  scope: string;
  /** A comment's artifact, an evidence record's issue (or ''). */
  parent: string;
  pos: number;
  /** An issue's status, an evidence record's receipt key (`<device>:<key>`), for filtering. */
  tag: string | null;
  body: string;
}

export const WORK_ROW_BYTES = 256 * 1024;

const SCHEMA = `CREATE TABLE IF NOT EXISTS work_rows (
    kind TEXT NOT NULL CHECK (kind IN ('artifact', 'comment', 'issue', 'evidence')),
    id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
    scope TEXT NOT NULL,
    parent TEXT NOT NULL DEFAULT '',
    pos INTEGER NOT NULL CHECK (pos >= 1),
    tag TEXT,
    body TEXT NOT NULL,
    PRIMARY KEY (kind, id));
  CREATE INDEX IF NOT EXISTS work_rows_order ON work_rows (kind, pos);
  CREATE INDEX IF NOT EXISTS work_rows_parent ON work_rows (kind, parent, pos);
  CREATE INDEX IF NOT EXISTS work_rows_tag ON work_rows (kind, tag);
  CREATE TABLE IF NOT EXISTS work_state (key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 300), value TEXT NOT NULL);`;

type Raw = Omit<WorkRow, 'pos'> & { pos: number | bigint };
const rowOf = (r: Raw): WorkRow => ({ ...r, pos: Number(r.pos) });

export class WorkRows {
  private readonly database: ProjectDatabase;
  readonly present: boolean;

  constructor(database: ProjectDatabase) {
    this.database = database;
    if (!database.readOnly && !database.isClosed) {
      database.db.exec(SCHEMA);
      this.present = true;
    } else {
      this.present = !!database.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work_rows'").get();
    }
  }

  private get db() { return this.database.db; }

  transaction<T>(fn: () => T): T { return this.database.transaction(fn); }

  private check(body: string): void {
    if (Buffer.byteLength(body, 'utf8') > WORK_ROW_BYTES) throw new CollabStoreError('oversize', 'A record is larger than this device keeps.');
  }

  get(kind: WorkRowKind, id: string): WorkRow | null {
    if (!this.present) return null;
    const r = this.db.prepare('SELECT * FROM work_rows WHERE kind = ? AND id = ?').get(kind, id) as Raw | undefined;
    return r ? rowOf(r) : null;
  }

  nextPos(): number {
    if (!this.present) return 1;
    const r = this.db.prepare('SELECT MAX(pos) AS p FROM work_rows').get() as { p: number | null };
    return Number(r.p ?? 0) + 1;
  }

  /** Adds a row unless one with its kind and id is there; true when added (a duplicate never replaces the first). */
  insertNew(row: WorkRow): boolean {
    this.database.writable();
    this.check(row.body);
    const r = this.db.prepare('INSERT OR IGNORE INTO work_rows (kind, id, scope, parent, pos, tag, body) VALUES (?, ?, ?, ?, ?, ?, ?)').run(row.kind, row.id, row.scope, row.parent, row.pos, row.tag, row.body);
    return Number(r.changes) > 0;
  }

  update(kind: WorkRowKind, id: string, patch: { body: string; tag?: string | null }): boolean {
    this.database.writable();
    this.check(patch.body);
    const r = patch.tag === undefined
      ? this.db.prepare('UPDATE work_rows SET body = ? WHERE kind = ? AND id = ?').run(patch.body, kind, id)
      : this.db.prepare('UPDATE work_rows SET body = ?, tag = ? WHERE kind = ? AND id = ?').run(patch.body, patch.tag, kind, id);
    return Number(r.changes) > 0;
  }

  /** A page in this device's order after `after`, optionally by parent or tag. */
  page(kind: WorkRowKind, after: number, limit: number, filter: { parent?: string; tag?: string } = {}): WorkRow[] {
    if (!this.present) return [];
    const where = ['kind = ?', 'pos > ?'], args: Array<string | number> = [kind, after];
    if (filter.parent !== undefined) { where.push('parent = ?'); args.push(filter.parent); }
    if (filter.tag !== undefined) { where.push('tag = ?'); args.push(filter.tag); }
    return (this.db.prepare(`SELECT * FROM work_rows WHERE ${where.join(' AND ')} ORDER BY pos LIMIT ?`).all(...args, limit) as Raw[]).map(rowOf);
  }

  count(kind: WorkRowKind, filter: { parent?: string; tag?: string } = {}): number {
    if (!this.present) return 0;
    const where = ['kind = ?'], args: string[] = [kind];
    if (filter.parent !== undefined) { where.push('parent = ?'); args.push(filter.parent); }
    if (filter.tag !== undefined) { where.push('tag = ?'); args.push(filter.tag); }
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM work_rows WHERE ${where.join(' AND ')}`).get(...args) as { n: number }).n);
  }

  all(kind: WorkRowKind): WorkRow[] {
    if (!this.present) return [];
    return (this.db.prepare('SELECT * FROM work_rows WHERE kind = ? ORDER BY pos').all(kind) as Raw[]).map(rowOf);
  }

  /** Removes every row in a scope not in `held`; how many went. */
  deleteOutside(held: ReadonlySet<string>): number {
    if (!this.present || this.database.readOnly) return 0;
    const scopes = (this.db.prepare('SELECT DISTINCT scope FROM work_rows').all() as Array<{ scope: string }>).map((r) => r.scope).filter((s) => !held.has(s));
    let n = 0;
    for (const s of scopes) n += Number(this.db.prepare('DELETE FROM work_rows WHERE scope = ?').run(s).changes);
    return n;
  }

  state(key: string): string | null {
    if (!this.present) return null;
    return (this.db.prepare('SELECT value FROM work_state WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  setState(key: string, value: string | null): void {
    this.database.writable();
    if (value === null) this.db.prepare('DELETE FROM work_state WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO work_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }
}
