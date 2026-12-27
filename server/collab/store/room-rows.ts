import type { ProjectDatabase } from './database.js';
import { CollabStoreError } from './paths.js';

/**
 * The shared room's records as one device holds them (package 3B, an addition to package 1C's store; nothing existing
 * changed): its messages, conversations, tasks and decisions, each as the latest projected events left it, in an order
 * kept on this device (`pos`), so the room's engine service pages from here instead of holding a project's conversation
 * in memory, and keeps what a replica's copy folds away. It is derived: the log is the truth, and the host can rebuild it
 * from the log at any time.
 *
 * Its two tables are made here with IF NOT EXISTS the first time a writable store is opened with this part, rather than
 * by a schema migration: they are a cache another build never reads, so an older build may keep writing the project's
 * log, queues and copy (a migration would make it open every project read-only), and only this cache would lag until
 * this build reads the log again. A read-only database without them reads as empty.
 *
 * Every row is in one scope; `deleteOutside` removes those of scopes this device's person no longer holds, so nothing
 * stays visible after access is taken away. Rows hold only what the device received, already projected for its person.
 */

export const ROOM_ROW_KINDS = ['conversation', 'message', 'task', 'decision'] as const;
export type RoomRowKind = (typeof ROOM_ROW_KINDS)[number];

export interface RoomRow {
  kind: RoomRowKind;
  id: string;
  scope: string;
  /** A message's conversation. */
  conv: string | null;
  /** A reply's thread (its first message's id); null for a message that is not a reply. */
  parent: string | null;
  /** A message's author (person id). */
  author: string | null;
  /** Order on this device, from 1; never a log sequence. */
  pos: number;
  /** The author's clock, for display. */
  at: number;
  deleted: boolean;
  /** A message that mentions this device's person. */
  mine: boolean;
  /** A task's or a decision's status, for filtering. */
  tag: string | null;
  /** The record as JSON (the model's shape). */
  body: string;
}

/** A row larger than this is not kept (bodies are bounded far below it; this guards the store against a hostile host). */
export const ROOM_ROW_BYTES = 256 * 1024;
/** Rows of one kind a device keeps; past it the oldest messages are dropped, the oldest tasks and decisions are not. */
export const ROOM_ROWS_MAX = 200_000;

const SCHEMA = `CREATE TABLE IF NOT EXISTS room_rows (
    kind TEXT NOT NULL CHECK (kind IN ('conversation', 'message', 'task', 'decision')),
    id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
    scope TEXT NOT NULL,
    conv TEXT, parent TEXT, author TEXT,
    pos INTEGER NOT NULL CHECK (pos >= 1),
    at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    mine INTEGER NOT NULL DEFAULT 0,
    tag TEXT,
    body TEXT NOT NULL,
    PRIMARY KEY (kind, id));
  CREATE INDEX IF NOT EXISTS room_rows_conv ON room_rows (kind, conv, parent, pos);
  CREATE INDEX IF NOT EXISTS room_rows_thread ON room_rows (parent, pos);
  CREATE INDEX IF NOT EXISTS room_rows_mine ON room_rows (mine, pos);
  CREATE INDEX IF NOT EXISTS room_rows_order ON room_rows (kind, pos);
  CREATE TABLE IF NOT EXISTS room_state (key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 300), value TEXT NOT NULL);`;

type Raw = { kind: RoomRowKind; id: string; scope: string; conv: string | null; parent: string | null; author: string | null; pos: number; at: number; deleted: number; mine: number; tag: string | null; body: string };
const rowOf = (r: Raw): RoomRow => ({ ...r, pos: Number(r.pos), at: Number(r.at), deleted: !!r.deleted, mine: !!r.mine });

export class RoomRows {
  private readonly database: ProjectDatabase;
  /** False on a read-only database that never had the tables: every read is empty. */
  readonly present: boolean;

  constructor(database: ProjectDatabase) {
    this.database = database;
    if (!database.readOnly && !database.isClosed) {
      database.db.exec(SCHEMA);
      this.present = true;
    } else {
      this.present = !!database.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_rows'").get();
    }
  }

  private get db() { return this.database.db; }

  /** One write transaction for a batch of changes (a tick's events); a throw inside rolls all of it back. */
  transaction<T>(fn: () => T): T {
    return this.database.transaction(fn);
  }

  get(kind: RoomRowKind, id: string): RoomRow | null {
    if (!this.present) return null;
    const r = this.db.prepare('SELECT * FROM room_rows WHERE kind = ? AND id = ?').get(kind, id) as Raw | undefined;
    return r ? rowOf(r) : null;
  }

  /** Adds a row unless one with its kind and id is there; true when it was added. A duplicate never replaces the first. */
  insertNew(row: RoomRow): boolean {
    this.database.writable();
    this.check(row.body);
    const r = this.db.prepare('INSERT OR IGNORE INTO room_rows (kind, id, scope, conv, parent, author, pos, at, deleted, mine, tag, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.kind, row.id, row.scope, row.conv, row.parent, row.author, row.pos, row.at, row.deleted ? 1 : 0, row.mine ? 1 : 0, row.tag, row.body);
    return Number(r.changes) > 0;
  }

  /** Changes a row's flags or body in place; its position and scope never change. False when there is no such row. */
  update(kind: RoomRowKind, id: string, patch: { body?: string; deleted?: boolean; mine?: boolean; tag?: string | null }): boolean {
    this.database.writable();
    const sets: string[] = [], args: Array<string | number | null> = [];
    if (patch.body !== undefined) { this.check(patch.body); sets.push('body = ?'); args.push(patch.body); }
    if (patch.deleted !== undefined) { sets.push('deleted = ?'); args.push(patch.deleted ? 1 : 0); }
    if (patch.mine !== undefined) { sets.push('mine = ?'); args.push(patch.mine ? 1 : 0); }
    if (patch.tag !== undefined) { sets.push('tag = ?'); args.push(patch.tag); }
    if (!sets.length) return !!this.get(kind, id);
    const r = this.db.prepare(`UPDATE room_rows SET ${sets.join(', ')} WHERE kind = ? AND id = ?`).run(...args, kind, id);
    return Number(r.changes) > 0;
  }

  /** Removes every row in a scope not in `held` (access was taken away); returns how many went. */
  deleteOutside(held: readonly string[]): number {
    if (!this.present) return 0;
    this.database.writable();
    const marks = held.map(() => '?').join(', ');
    const r = held.length ? this.db.prepare(`DELETE FROM room_rows WHERE scope NOT IN (${marks})`).run(...held) : this.db.prepare('DELETE FROM room_rows').run();
    return Number(r.changes);
  }

  /** Drops the oldest messages past `keep` (never conversations, tasks or decisions); returns how many went. */
  trimMessages(keep = ROOM_ROWS_MAX): number {
    if (!this.present) return 0;
    const n = Number((this.db.prepare("SELECT COUNT(*) AS n FROM room_rows WHERE kind = 'message'").get() as { n: number }).n);
    if (n <= keep) return 0;
    this.database.writable();
    const r = this.db.prepare("DELETE FROM room_rows WHERE kind = 'message' AND pos IN (SELECT pos FROM room_rows WHERE kind = 'message' ORDER BY pos LIMIT ?)").run(n - keep);
    return Number(r.changes);
  }

  /** Every row of a kind, in order (conversations; bounded by the room's own limits). */
  all(kind: RoomRowKind, limit = 10_000): RoomRow[] {
    if (!this.present) return [];
    return (this.db.prepare('SELECT * FROM room_rows WHERE kind = ? ORDER BY pos LIMIT ?').all(kind, limit) as Raw[]).map(rowOf);
  }

  /** Rows of a kind after a position, oldest first, optionally with one tag (a task's status). */
  after(kind: RoomRowKind, afterPos: number, limit: number, tag?: string): RoomRow[] {
    if (!this.present) return [];
    const rows = tag === undefined
      ? this.db.prepare('SELECT * FROM room_rows WHERE kind = ? AND pos > ? ORDER BY pos LIMIT ?').all(kind, afterPos, limit)
      : this.db.prepare('SELECT * FROM room_rows WHERE kind = ? AND tag = ? AND pos > ? ORDER BY pos LIMIT ?').all(kind, tag, afterPos, limit);
    return (rows as Raw[]).map(rowOf);
  }

  /** A conversation's messages that are not replies, newest first, before a position. */
  roots(conv: string, beforePos: number, limit: number): RoomRow[] {
    if (!this.present) return [];
    return (this.db.prepare("SELECT * FROM room_rows WHERE kind = 'message' AND conv = ? AND parent IS NULL AND pos < ? ORDER BY pos DESC LIMIT ?").all(conv, beforePos, limit) as Raw[]).map(rowOf);
  }

  /** A thread's replies, oldest first, after a position. */
  replies(parent: string, afterPos: number, limit: number): RoomRow[] {
    if (!this.present) return [];
    return (this.db.prepare("SELECT * FROM room_rows WHERE kind = 'message' AND parent = ? AND pos > ? ORDER BY pos LIMIT ?").all(parent, afterPos, limit) as Raw[]).map(rowOf);
  }

  /** How many replies (not deleted) each of these threads has here, and when the last was written. */
  threadSizes(parents: readonly string[]): Map<string, { replies: number; lastAt: number | null }> {
    const out = new Map<string, { replies: number; lastAt: number | null }>();
    if (!this.present || parents.length === 0) return out;
    for (let at = 0; at < parents.length; at += 200) {
      const part = parents.slice(at, at + 200);
      const rows = this.db.prepare(`SELECT parent, COUNT(*) AS n, MAX(at) AS last FROM room_rows WHERE kind = 'message' AND deleted = 0 AND parent IN (${part.map(() => '?').join(', ')}) GROUP BY parent`).all(...part) as Array<{ parent: string; n: number; last: number | null }>;
      for (const r of rows) out.set(r.parent, { replies: Number(r.n), lastAt: r.last === null ? null : Number(r.last) });
    }
    return out;
  }

  /** Messages that mention this device's person, newest first, before a position. */
  mentions(beforePos: number, limit: number): RoomRow[] {
    if (!this.present) return [];
    return (this.db.prepare("SELECT * FROM room_rows WHERE kind = 'message' AND mine = 1 AND deleted = 0 AND pos < ? ORDER BY pos DESC LIMIT ?").all(beforePos, limit) as Raw[]).map(rowOf);
  }

  /** In one conversation: messages after a position that are not deleted and not by `exceptAuthor`, and how many mention this person. */
  unread(conv: string, afterPos: number, exceptAuthor: string): { unread: number; mentions: number } {
    if (!this.present) return { unread: 0, mentions: 0 };
    const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(mine), 0) AS m FROM room_rows WHERE kind = 'message' AND conv = ? AND deleted = 0 AND pos > ? AND author IS NOT ?").get(conv, afterPos, exceptAuthor) as { n: number; m: number };
    return { unread: Number(r.n), mentions: Number(r.m) };
  }

  /** Per conversation: how many messages (not deleted) it has here and when the last was written. */
  conversationSizes(): Map<string, { messages: number; lastAt: number | null }> {
    const out = new Map<string, { messages: number; lastAt: number | null }>();
    if (!this.present) return out;
    for (const r of this.db.prepare("SELECT conv, COUNT(*) AS n, MAX(at) AS last FROM room_rows WHERE kind = 'message' AND deleted = 0 GROUP BY conv").all() as Array<{ conv: string; n: number; last: number | null }>) {
      out.set(r.conv, { messages: Number(r.n), lastAt: r.last === null ? null : Number(r.last) });
    }
    return out;
  }

  count(kind: RoomRowKind): number {
    if (!this.present) return 0;
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM room_rows WHERE kind = ?').get(kind) as { n: number }).n);
  }

  /** A small named value this part keeps (its place in the log or the copy, settings, local read positions, preferences). */
  state(key: string): string | null {
    if (!this.present) return null;
    return (this.db.prepare('SELECT value FROM room_state WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  setState(key: string, value: string | null): void {
    this.database.writable();
    if (value === null) this.db.prepare('DELETE FROM room_state WHERE key = ?').run(key);
    else {
      this.check(value);
      this.db.prepare('INSERT INTO room_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
    }
  }

  /** Forgets everything this part holds (a rebuild from the log follows). */
  clear(): void {
    if (!this.present) return;
    this.database.transaction(() => { this.db.exec('DELETE FROM room_rows; DELETE FROM room_state;'); });
  }

  private check(text: string): void {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > ROOM_ROW_BYTES) throw new CollabStoreError('too-large', 'A room record is larger than a device keeps, so it was not saved.');
  }
}
