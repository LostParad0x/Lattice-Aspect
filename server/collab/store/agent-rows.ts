import type { ProjectDatabase } from './database.js';
import { CollabStoreError } from './paths.js';

/**
 * Offered agents' terms and runs as one device holds them, and the receipts this device keeps as an executor (package 5A,
 * an addition to package 1C's store; nothing existing changed).
 *
 * `agent_rows` is derived, like the room's rows: each offer's terms and each run as the latest projected events left them,
 * in an order kept on this device, so a replica keeps what its copy folds away. The log is the truth.
 *
 * `agent_receipts` is not derived: it is what this device, executing a run, wrote before it told anyone (a claim it is
 * about to send, a stage it reached, a result it got), so a crash or a lost link after the work and before the host's
 * acknowledgment leaves the fact here to send again under the same key, never a second run. `acked` is set once the host
 * accepted or refused it.
 *
 * The tables are made with IF NOT EXISTS the first time a writable store is opened with this part, not by a migration
 * (the room's reason: an older build may keep writing the project's log; only this part lags). A read-only database
 * without them reads as empty.
 */

export type AgentRowKind = 'terms' | 'run';
export interface AgentRow { kind: AgentRowKind; id: string; pos: number; body: string }
export interface LocalReceipt {
  key: string;
  run: string;
  attempt: number;
  pos: number;
  body: string;
  /** 0: kept here, not yet answered; 1: the host accepted it; 2: the host refused it. */
  acked: 0 | 1 | 2;
}

export const AGENT_ROW_BYTES = 1024 * 1024;
export const LOCAL_RECEIPTS_MAX = 20_000;

const SCHEMA = `CREATE TABLE IF NOT EXISTS agent_rows (
    kind TEXT NOT NULL CHECK (kind IN ('terms', 'run')),
    id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
    pos INTEGER NOT NULL CHECK (pos >= 1),
    body TEXT NOT NULL,
    PRIMARY KEY (kind, id));
  CREATE INDEX IF NOT EXISTS agent_rows_order ON agent_rows (kind, pos);
  CREATE TABLE IF NOT EXISTS agent_receipts (
    key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 300),
    run TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    pos INTEGER NOT NULL,
    body TEXT NOT NULL,
    acked INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS agent_receipts_run ON agent_receipts (run, pos);
  CREATE INDEX IF NOT EXISTS agent_receipts_open ON agent_receipts (acked, pos);
  CREATE TABLE IF NOT EXISTS agent_state (key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 300), value TEXT NOT NULL);`;

export class AgentRows {
  private readonly database: ProjectDatabase;
  readonly present: boolean;

  constructor(database: ProjectDatabase) {
    this.database = database;
    if (!database.readOnly && !database.isClosed) {
      database.db.exec(SCHEMA);
      this.present = true;
    } else {
      this.present = !!database.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_rows'").get();
    }
  }

  private get db() { return this.database.db; }

  transaction<T>(fn: () => T): T {
    return this.database.transaction(fn);
  }

  private check(body: string): void {
    if (Buffer.byteLength(body, 'utf8') > AGENT_ROW_BYTES) throw new CollabStoreError('too-large', 'The record is too large to keep.');
  }

  all(kind: AgentRowKind): AgentRow[] {
    if (!this.present) return [];
    return (this.db.prepare('SELECT kind, id, pos, body FROM agent_rows WHERE kind = ? ORDER BY pos').all(kind) as unknown as AgentRow[]).map((r) => ({ ...r, pos: Number(r.pos) }));
  }

  /** Writes a row, keeping its first position. */
  put(kind: AgentRowKind, id: string, body: string): void {
    this.database.writable();
    this.check(body);
    const existing = this.db.prepare('SELECT pos FROM agent_rows WHERE kind = ? AND id = ?').get(kind, id) as { pos: number } | undefined;
    if (existing) { this.db.prepare('UPDATE agent_rows SET body = ? WHERE kind = ? AND id = ?').run(body, kind, id); return; }
    const pos = Number((this.db.prepare('SELECT COALESCE(MAX(pos), 0) AS m FROM agent_rows').get() as { m: number }).m) + 1;
    this.db.prepare('INSERT INTO agent_rows (kind, id, pos, body) VALUES (?, ?, ?, ?)').run(kind, id, pos, body);
  }

  remove(kind: AgentRowKind, id: string): void {
    this.database.writable();
    this.db.prepare('DELETE FROM agent_rows WHERE kind = ? AND id = ?').run(kind, id);
  }

  state(key: string): string | null {
    if (!this.present) return null;
    const r = this.db.prepare('SELECT value FROM agent_state WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  setState(key: string, value: string): void {
    this.database.writable();
    this.db.prepare('INSERT INTO agent_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // ---------------------------------------------------------------- this device's own receipts as an executor

  /** Keeps a receipt under its key; a repeat with the same key keeps the first. True when it was new. */
  keep(r: Omit<LocalReceipt, 'pos' | 'acked'>): boolean {
    this.database.writable();
    this.check(r.body);
    const count = Number((this.db.prepare('SELECT COUNT(*) AS n FROM agent_receipts').get() as { n: number }).n);
    if (count >= LOCAL_RECEIPTS_MAX) {
      // the oldest answered ones go; an unanswered one is never dropped
      this.db.prepare('DELETE FROM agent_receipts WHERE key IN (SELECT key FROM agent_receipts WHERE acked <> 0 ORDER BY pos LIMIT 1000)').run();
    }
    const pos = Number((this.db.prepare('SELECT COALESCE(MAX(pos), 0) AS m FROM agent_receipts').get() as { m: number }).m) + 1;
    const res = this.db.prepare('INSERT OR IGNORE INTO agent_receipts (key, run, attempt, pos, body, acked) VALUES (?, ?, ?, ?, ?, 0)').run(r.key, r.run, r.attempt, pos, r.body);
    return Number(res.changes) > 0;
  }

  receipt(key: string): LocalReceipt | null {
    if (!this.present) return null;
    const r = this.db.prepare('SELECT * FROM agent_receipts WHERE key = ?').get(key) as LocalReceipt | undefined;
    return r ? { ...r, pos: Number(r.pos), attempt: Number(r.attempt), acked: Number(r.acked) as 0 | 1 | 2 } : null;
  }

  markAcked(key: string, acked: 1 | 2): void {
    this.database.writable();
    this.db.prepare('UPDATE agent_receipts SET acked = ? WHERE key = ?').run(acked, key);
  }

  /** Receipts not yet answered, oldest first. */
  unanswered(limit = 100): LocalReceipt[] {
    if (!this.present) return [];
    return (this.db.prepare('SELECT * FROM agent_receipts WHERE acked = 0 ORDER BY pos LIMIT ?').all(limit) as unknown as LocalReceipt[]).map((r) => ({ ...r, pos: Number(r.pos), attempt: Number(r.attempt), acked: 0 as const }));
  }

  /** A run's receipts on this device, oldest first. */
  ofRun(run: string): LocalReceipt[] {
    if (!this.present) return [];
    return (this.db.prepare('SELECT * FROM agent_receipts WHERE run = ? ORDER BY pos').all(run) as unknown as LocalReceipt[]).map((r) => ({ ...r, pos: Number(r.pos), attempt: Number(r.attempt), acked: Number(r.acked) as 0 | 1 | 2 }));
  }
}
