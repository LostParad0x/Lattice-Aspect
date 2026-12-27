import type { ProjectDatabase } from './database.js';
import { legacyReplicaCommandId } from './database.js';
import { CollabStoreError, guardStoreMethods } from './paths.js';

/**
 * What a replica keeps of a shared project it joined, on the project's database (package 1C; added in package 2D's fix
 * pass so the session layer's `ReplicaStore` has a store API instead of the binding writing these tables itself).
 *
 * A replica has no log of its own (it never learns the log's sequence, by design): it keeps a meta document, the host's
 * sealed cursor, the last permitted snapshot, events of unknown types carried past a fold, the items applied after the
 * snapshot, and its own commands until they are settled. The store treats every body as opaque text it bounds and keeps
 * in order; what the text means is the session layer's.
 *
 * Every write is one transaction of the database (`ProjectDatabase.transaction`), so a crash keeps each write whole or
 * not at all, and a store opened read-only (written by a newer build) refuses every write here as it does elsewhere:
 * - the meta document, the cursor, the snapshot and the carried events are rows of `meta` under `replica.` names;
 * - items are rows of `replica_items`, numbered by SQLite itself (no id from the host ever names a row);
 * - commands are rows of `replica_commands` keyed by their command key, with the session's whole entry as the body.
 *
 * The replica's tables are its own (schema 2, store fix pass 2): in schema 1 they were the queues' `inbox` and `outbox`,
 * so the queues' pruning deleted a replica's items and the replica's clear deleted the queues' commands. Nothing here
 * reads or writes `inbox` or `outbox` now, and `ProjectQueues` never touches these tables. Every method checks its
 * values first and is wrapped so that nothing it throws is a raw SQLite error (`guardStoreMethods`).
 */

export interface ReplicaLimits {
  /** Items after the snapshot (the session folds long before: 20,000). */
  items: number;
  /** The items' bodies together, in bytes: the count alone allowed 50,000 rows of 1 MiB (about 49 GiB). */
  itemBytes: number;
  /** Commands kept, settled ones included (the session keeps at most 2,000). */
  commands: number;
  /** One item's or one command's body, in bytes. */
  rowBytes: number;
  /** One document, in bytes: the meta, the snapshot (up to the core's 130,000 entries) or the carried events. */
  docBytes: number;
}

export const REPLICA_LIMITS: ReplicaLimits = { items: 50_000, itemBytes: 512 * 1024 * 1024, commands: 10_000, rowBytes: 1024 * 1024, docBytes: 64 * 1024 * 1024 };

export type ReplicaCommandState = 'pending' | 'sent' | 'accepted' | 'rejected';
export interface ReplicaCommandRow {
  key: string;
  kind: string;
  state: ReplicaCommandState;
  attempts: number;
  /** A short reason code, for 1C's durability view. */
  detail: string | null;
  createdAt: number;
  body: string;
}

export interface ReplicaRowsLoaded {
  meta: string | null;
  cursor: string | null;
  snapshot: string | null;
  carried: string | null;
  items: string[];
  commands: string[];
}

const NAME = { meta: 'replica.meta', cursor: 'replica.cursor', snapshot: 'replica.snapshot', carried: 'replica.carried', counter: 'replica.items' } as const;
const STATES: ReadonlySet<string> = new Set(['pending', 'sent', 'accepted', 'rejected']);
const text = (s: Buffer | Uint8Array) => Buffer.from(s).toString('utf8');

function mustText(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new CollabStoreError('bad-value', `The replica's ${what} must be text.`);
  return value;
}

export class ReplicaRows {
  private readonly database: ProjectDatabase;
  readonly limits: ReplicaLimits;

  constructor(database: ProjectDatabase, limits: Partial<ReplicaLimits> = {}) {
    this.database = database;
    this.limits = { ...REPLICA_LIMITS, ...limits };
  }

  private get db() { return this.database.db; }

  /**
   * A schema 1 database that this build may only read (a newer build's marker stopped the migration) still has the
   * replica's rows in the shared tables; they are read from there, by the same rules migration 2 uses, and never written.
   */
  private get legacy(): boolean { return this.database.schemaVersion < 2; }

  private doc(name: string): string | null {
    return this.database.meta(name) ?? null;
  }

  private put(name: string, value: string): void {
    mustText(value, 'document');
    if (Buffer.byteLength(value, 'utf8') > this.limits.docBytes) throw new CollabStoreError('too-large', 'The replica\'s copy is larger than a project\'s copy can be, so it was not saved.');
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(name, value);
  }

  private checkRow(body: unknown): number {
    const bytes = Buffer.byteLength(mustText(body, 'item or command'), 'utf8');
    if (bytes > this.limits.rowBytes) throw new CollabStoreError('too-large', `The item is larger than ${Math.round(this.limits.rowBytes / 1024)} KB, so it was not saved.`);
    return bytes;
  }

  /** Everything kept, in order: items by their local number, commands by when they were made. */
  load(): ReplicaRowsLoaded {
    let items: string[], commands: string[];
    if (this.legacy) {
      items = (this.db.prepare("SELECT body FROM inbox WHERE source = 'replica-copy' ORDER BY seq").all() as Array<{ body: Uint8Array }>).map((r) => text(r.body));
      commands = (this.db.prepare('SELECT id, command_key, body FROM outbox WHERE command_key IS NOT NULL ORDER BY created_at, rowid').all() as Array<{ id: string; command_key: string; body: Uint8Array }>)
        .filter((r) => r.id === legacyReplicaCommandId(r.command_key)).map((r) => text(r.body));
    } else {
      items = (this.db.prepare('SELECT body FROM replica_items ORDER BY n').all() as Array<{ body: Uint8Array }>).map((r) => text(r.body));
      commands = (this.db.prepare('SELECT body FROM replica_commands ORDER BY created_at, rowid').all() as Array<{ body: Uint8Array }>).map((r) => text(r.body));
    }
    return { meta: this.doc(NAME.meta), cursor: this.doc(NAME.cursor), snapshot: this.doc(NAME.snapshot), carried: this.doc(NAME.carried), items, commands };
  }

  /** The meta document alone (cheap: no items or commands are read). */
  meta(): string | null { return this.doc(NAME.meta); }
  hasSnapshot(): boolean { return this.doc(NAME.snapshot) !== null; }

  /** Commands not yet answered by the host (pending or sent), for the store's status. */
  pendingCommandCount(): number {
    if (this.legacy) return 0;
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM replica_commands WHERE state IN ('pending', 'sent')").get() as { n: number }).n);
  }

  /** The meta document and the cursor it holds, in one write. */
  saveMeta(meta: string, cursor: string | null): void {
    mustText(meta, 'meta document');
    if (cursor !== null) mustText(cursor, 'cursor');
    this.database.transaction(() => {
      this.put(NAME.meta, meta);
      if (cursor === null) this.db.prepare('DELETE FROM meta WHERE key = ?').run(NAME.cursor); else this.put(NAME.cursor, cursor);
    });
  }

  /** A new snapshot replaces the copy: the items after the old one go, the carried events and the cursor are set, in one write. */
  replaceCopy(input: { snapshot: string; carried: string; cursor: string }): void {
    if (!input || typeof input !== 'object') throw new CollabStoreError('bad-value', 'A new copy needs its snapshot, carried events and cursor.');
    mustText(input.snapshot, 'snapshot'); mustText(input.carried, 'carried events'); mustText(input.cursor, 'cursor');
    this.database.transaction(() => {
      this.put(NAME.snapshot, input.snapshot);
      this.put(NAME.carried, input.carried);
      this.db.prepare('DELETE FROM replica_items').run();
      this.put(NAME.cursor, input.cursor);
    });
  }

  /** Items applied after the snapshot and the cursor after the last of them, in one write. */
  appendItems(items: string[], cursor: string): void {
    if (!Array.isArray(items)) throw new CollabStoreError('bad-value', 'Items come as a list of text.');
    mustText(cursor, 'cursor');
    let adding = 0;
    for (const item of items) adding += this.checkRow(item);
    this.database.transaction(() => {
      const held = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM replica_items').get() as { n: number; b: number };
      if (Number(held.n) + items.length > this.limits.items) throw new CollabStoreError('inbox-full', 'The replica holds as many items after its snapshot as it keeps; it was not saved and the copy is taken afresh.');
      if (Number(held.b) + adding > this.limits.itemBytes) throw new CollabStoreError('inbox-full', 'The replica\'s items after its snapshot take as much space as they may; they were not saved and the copy is taken afresh.');
      const insert = this.db.prepare('INSERT INTO replica_items (body, bytes) VALUES (?, ?)');
      for (const item of items) { const body = Buffer.from(item, 'utf8'); insert.run(body, body.byteLength); }
      this.put(NAME.cursor, cursor);
    });
  }

  /** Saves a command, or its new state, under its command key. */
  putCommand(row: ReplicaCommandRow): void {
    if (!row || typeof row !== 'object') throw new CollabStoreError('bad-value', 'A command row is needed.');
    if (typeof row.key !== 'string' || !row.key || row.key.length > 240) throw new CollabStoreError('bad-id', 'A command key is 1 to 240 characters.');
    mustText(row.kind, 'command kind');
    if (typeof row.state !== 'string' || !STATES.has(row.state)) throw new CollabStoreError('bad-value', 'A command is pending, sent, accepted or rejected.');
    if (!Number.isSafeInteger(row.attempts) || row.attempts < 0) throw new CollabStoreError('bad-value', 'A command\'s attempts are a whole number from 0.');
    if (!Number.isSafeInteger(row.createdAt) || row.createdAt < 0) throw new CollabStoreError('bad-value', 'A command\'s creation time is a whole number of milliseconds.');
    if (row.detail !== null && row.detail !== undefined) mustText(row.detail, 'command detail');
    this.checkRow(row.body);
    this.database.transaction(() => {
      const known = this.db.prepare('SELECT 1 FROM replica_commands WHERE key = ?').get(row.key);
      if (!known && Number((this.db.prepare('SELECT COUNT(*) AS n FROM replica_commands').get() as { n: number }).n) >= this.limits.commands) {
        throw new CollabStoreError('outbox-full', 'Too many commands are kept on this device; settle or drop some first.');
      }
      this.db.prepare(`INSERT INTO replica_commands (key, kind, state, attempts, detail, created_at, updated_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET body = excluded.body, state = excluded.state, attempts = excluded.attempts, detail = excluded.detail, updated_at = excluded.updated_at`)
        .run(row.key, row.kind.slice(0, 80), row.state, row.attempts, row.detail ? row.detail.slice(0, 1000) : null, row.createdAt, this.database.now(), Buffer.from(row.body, 'utf8'));
    });
  }

  deleteCommand(key: string): void {
    mustText(key, 'command key');
    this.database.transaction(() => { this.db.prepare('DELETE FROM replica_commands WHERE key = ?').run(key); });
  }

  /** Forgets every replica row (an attempt to join that never joined), in one write. The queues' rows are not touched. */
  clear(): void {
    this.database.transaction(() => {
      this.db.prepare('DELETE FROM meta WHERE key IN (?, ?, ?, ?, ?)').run(NAME.meta, NAME.cursor, NAME.snapshot, NAME.carried, NAME.counter);
      this.db.prepare('DELETE FROM replica_items').run();
      this.db.prepare('DELETE FROM replica_commands').run();
    });
  }
}
guardStoreMethods(ReplicaRows);

/**
 * Small named documents another engine part keeps beside a project (package 2D: how it holds the project, the host's
 * generation schedule, a creation in progress). Names are lower-case words with dots and dashes under a part's own
 * prefix; the store's own names and the replica's are refused. Each write is one transaction; a read-only store refuses it.
 */
export class KeyValueRows {
  private readonly database: ProjectDatabase;
  private readonly maxBytes: number;
  constructor(database: ProjectDatabase, maxBytes = 1024 * 1024) { this.database = database; this.maxBytes = maxBytes; }

  private check(name: string): void {
    if (!/^[a-z][a-z0-9-]{0,31}\.[a-z0-9.-]{1,64}$/.test(name) || name.startsWith('replica.')) throw new CollabStoreError('bad-id', 'Not a name another part may keep a document under.');
  }

  get(name: string): string | null {
    this.check(name);
    return this.database.meta(name) ?? null;
  }

  set(name: string, value: string): void {
    this.check(name);
    if (Buffer.byteLength(value, 'utf8') > this.maxBytes) throw new CollabStoreError('too-large', 'The document is too large to keep beside the project.');
    this.database.transaction(() => { this.database.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(name, value); });
  }

  delete(name: string): void {
    this.check(name);
    this.database.transaction(() => { this.database.db.prepare('DELETE FROM meta WHERE key = ?').run(name); });
  }
}

