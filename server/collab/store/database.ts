import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CollabStoreError, ensureMarker, projectPaths, readMarker, toStoreError, type ProjectPaths } from './paths.js';

/**
 * One shared project's SQLite database (docs/collab/ARCHITECTURE.md, decision 2; package 1C), modelled on the MCP
 * gateway's EventStore: `node:sqlite`, WAL, `synchronous = FULL` so a commit that returned is on disk, `user_version` for
 * the schema, foreign keys on. It runs in the engine process only, never in the service (which is Electron's main
 * process in the installed app), so a slow disk never stalls the window.
 *
 * Read-only when newer: a database whose user_version is above this code's, or a data marker that says a newer reader is
 * needed, is opened read-only and says so. It is never migrated down and never written: the newer build's data stays
 * exactly as it left it, and this build can still show what it can read.
 */

export const STORE_SCHEMA_VERSION = 5;

/** The replica's command rows in a version 1 database were keyed by this digest of the command key (see migration 2). */
export const legacyReplicaCommandId = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 40);

/**
 * Version 2 (store fix pass 2): the replica's copy and commands get tables of their own. In version 1 they shared `inbox`
 * and `outbox` with the queues, so the queues' pruning deleted a replica's items, a host's id could collide with a
 * replica's numbered rows, and the replica's load and clear read and deleted the queues' commands. Rows a version 1
 * replica wrote are moved across: items are the `inbox` rows from the source `replica-copy` (their order kept), and
 * commands are the `outbox` rows whose id is the digest of their command key, which no queue row ever is (a queue's id is
 * given by its caller or random). Transfers also learn who started them, so one sender's finished rows bound only its own.
 */
function migrateTo2(db: DatabaseSync): void {
  db.exec(`CREATE TABLE replica_items (n INTEGER PRIMARY KEY AUTOINCREMENT, body BLOB NOT NULL, bytes INTEGER NOT NULL CHECK (bytes >= 0));
    CREATE TABLE replica_commands (key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 240), kind TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'accepted', 'rejected')), attempts INTEGER NOT NULL CHECK (attempts >= 0),
      detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, body BLOB NOT NULL);
    CREATE INDEX replica_commands_order ON replica_commands(created_at);
    ALTER TABLE transfers ADD COLUMN caller TEXT NOT NULL DEFAULT '';
    CREATE INDEX transfers_caller ON transfers(caller, state, updated_at);`);
  // SQLite numbers the items itself, in the order schema 1 kept them (sequence, then the order the rows were written).
  // Schema 1 never made `inbox.seq` unique, so two items with one sequence are legal there; copying the sequence as the
  // number (store fix pass 2) failed on them, rolled back, and so failed every later open (store fix pass 3, item 4).
  // A body is copied as bytes whatever type SQLite kept it as, so the byte count is right for text bodies too.
  db.exec(`INSERT INTO replica_items (body, bytes) SELECT CAST(body AS BLOB), length(CAST(body AS BLOB)) FROM inbox WHERE source = 'replica-copy' ORDER BY seq, rowid;
    DELETE FROM inbox WHERE source = 'replica-copy';
    DELETE FROM meta WHERE key = 'replica.items';`);
  const rows = db.prepare('SELECT id, command_key, kind, body, state, attempts, detail, created_at, updated_at FROM outbox WHERE command_key IS NOT NULL ORDER BY rowid').all() as Array<Record<string, unknown>>;
  const put = db.prepare('INSERT OR REPLACE INTO replica_commands (key, kind, state, attempts, detail, created_at, updated_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const drop = db.prepare('DELETE FROM outbox WHERE id = ?');
  // schema 1's columns have SQLite's loose types: an attempt count or a time may hold text, a body text. Each value is
  // brought to what the new table takes, so no row a schema 1 database may hold can stop the migration
  const whole = (v: unknown) => { const n = Number(v); return Number.isSafeInteger(n) ? n : 0; };
  for (const r of rows) {
    const key = r.command_key, id = r.id;
    if (typeof key !== 'string' || typeof id !== 'string' || !key || key.length > 240 || id !== legacyReplicaCommandId(key)) continue;
    const body = r.body instanceof Uint8Array ? r.body : Buffer.from(String(r.body ?? ''), 'utf8');
    put.run(key, String(r.kind ?? ''), String(r.state), Math.max(0, whole(r.attempts)), r.detail == null ? null : String(r.detail), whole(r.created_at), whole(r.updated_at), body);
    drop.run(id);
  }
}

/**
 * Version 3 (store fix pass 3, item 2): a transfer is named by its caller and its id together. Transfer ids are chosen
 * by the sending peer, so with `id` alone as the key one sender could reach another's transfer by naming its id; now two
 * callers may use the same id without meeting. Each transfer gets a number of its own (`key`, never reused), which the
 * chunk tables refer to. Schema 2's ids were unique, so its rows move across one for one, chunks and expected hashes with
 * them, and a transfer under way resumes after the upgrade.
 */
function migrateTo3(db: DatabaseSync): void {
  db.exec(`CREATE TABLE transfers_v3 (key INTEGER PRIMARY KEY AUTOINCREMENT, caller TEXT NOT NULL, id TEXT NOT NULL, hash TEXT NOT NULL, length INTEGER NOT NULL,
      chunk_size INTEGER NOT NULL, chunk_count INTEGER NOT NULL, chunk_digest TEXT, temp_name TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('receiving', 'finishing', 'committed', 'failed', 'cancelled')),
      error TEXT, detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (caller, id));
    INSERT INTO transfers_v3 (caller, id, hash, length, chunk_size, chunk_count, chunk_digest, temp_name, state, error, detail, created_at, updated_at)
      SELECT caller, id, hash, length, chunk_size, chunk_count, chunk_digest, temp_name, state, error, detail, created_at, updated_at FROM transfers ORDER BY rowid;
    CREATE TABLE transfer_expected_v3 (transfer_key INTEGER NOT NULL REFERENCES transfers_v3(key) ON DELETE CASCADE, idx INTEGER NOT NULL, chunk_hash TEXT NOT NULL,
      PRIMARY KEY (transfer_key, idx));
    INSERT INTO transfer_expected_v3 (transfer_key, idx, chunk_hash) SELECT t.key, e.idx, e.chunk_hash FROM transfer_expected e JOIN transfers_v3 t ON t.id = e.transfer_id;
    CREATE TABLE transfer_chunks_v3 (transfer_key INTEGER NOT NULL REFERENCES transfers_v3(key) ON DELETE CASCADE, idx INTEGER NOT NULL, chunk_hash TEXT NOT NULL,
      PRIMARY KEY (transfer_key, idx));
    INSERT INTO transfer_chunks_v3 (transfer_key, idx, chunk_hash) SELECT t.key, c.idx, c.chunk_hash FROM transfer_chunks c JOIN transfers_v3 t ON t.id = c.transfer_id;
    DROP TABLE transfer_expected;
    DROP TABLE transfer_chunks;
    DROP TABLE transfers;
    ALTER TABLE transfers_v3 RENAME TO transfers;
    ALTER TABLE transfer_expected_v3 RENAME TO transfer_expected;
    ALTER TABLE transfer_chunks_v3 RENAME TO transfer_chunks;
    CREATE INDEX transfers_state ON transfers(state, updated_at);
    CREATE INDEX transfers_caller ON transfers(caller, state, updated_at);`);
}

/**
 * Version 4 (store fix pass 4, items 1 and 4). A stalled transfer can now expire: its staged bytes are freed and its row
 * kept for a while as `expired`, so the sender gets a clear answer. SQLite cannot change a CHECK constraint in place, so
 * `transfers` is rebuilt as migration 3 rebuilt it (children dropped before the parent, so no cascade runs), keeping each
 * row's `key`, chunks and expected hashes. A reference now records the caller it was added for (`blob_refs.caller`, and
 * `blobs.pending_ref_caller` for one waiting on its rename), so references can be capped per peer; rows already there
 * were this device's own or a schema the peers never reached, and are counted as this device's ('').
 */
function migrateTo4(db: DatabaseSync): void {
  db.exec(`CREATE TABLE transfers_v4 (key INTEGER PRIMARY KEY AUTOINCREMENT, caller TEXT NOT NULL, id TEXT NOT NULL, hash TEXT NOT NULL, length INTEGER NOT NULL,
      chunk_size INTEGER NOT NULL, chunk_count INTEGER NOT NULL, chunk_digest TEXT, temp_name TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('receiving', 'finishing', 'committed', 'failed', 'cancelled', 'expired')),
      error TEXT, detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (caller, id));
    INSERT INTO transfers_v4 (key, caller, id, hash, length, chunk_size, chunk_count, chunk_digest, temp_name, state, error, detail, created_at, updated_at)
      SELECT key, caller, id, hash, length, chunk_size, chunk_count, chunk_digest, temp_name, state, error, detail, created_at, updated_at FROM transfers ORDER BY key;
    CREATE TABLE transfer_expected_v4 (transfer_key INTEGER NOT NULL REFERENCES transfers_v4(key) ON DELETE CASCADE, idx INTEGER NOT NULL, chunk_hash TEXT NOT NULL,
      PRIMARY KEY (transfer_key, idx));
    INSERT INTO transfer_expected_v4 (transfer_key, idx, chunk_hash) SELECT transfer_key, idx, chunk_hash FROM transfer_expected;
    CREATE TABLE transfer_chunks_v4 (transfer_key INTEGER NOT NULL REFERENCES transfers_v4(key) ON DELETE CASCADE, idx INTEGER NOT NULL, chunk_hash TEXT NOT NULL,
      PRIMARY KEY (transfer_key, idx));
    INSERT INTO transfer_chunks_v4 (transfer_key, idx, chunk_hash) SELECT transfer_key, idx, chunk_hash FROM transfer_chunks;
    DROP TABLE transfer_expected;
    DROP TABLE transfer_chunks;
    DROP TABLE transfers;
    ALTER TABLE transfers_v4 RENAME TO transfers;
    ALTER TABLE transfer_expected_v4 RENAME TO transfer_expected;
    ALTER TABLE transfer_chunks_v4 RENAME TO transfer_chunks;
    CREATE INDEX transfers_state ON transfers(state, updated_at);
    CREATE INDEX transfers_caller ON transfers(caller, state, updated_at);
    ALTER TABLE blob_refs ADD COLUMN caller TEXT NOT NULL DEFAULT '';
    CREATE INDEX blob_refs_caller ON blob_refs(caller);
    ALTER TABLE blobs ADD COLUMN pending_ref_caller TEXT NOT NULL DEFAULT '';`);
}

/**
 * Version 5 (package 4C, shared documents in the engine): the document layer's update log (server/collab/docs/log.ts).
 * Version 1's `doc_updates` holds only accepted updates keyed by a growing id, but the document layer also keeps this
 * device's unsent updates (no sequence yet), finds an update by the SHA-256 of its bytes, compacts by sequence (on a
 * replica an update accepted late can carry a lower id than one accepted earlier), and keeps a durable sync cursor. Those
 * live in tables of their own (doc-entries.ts); `doc_updates` and `doc_snapshots` are left as they are. `IF NOT EXISTS`,
 * because a test that turns a database back into an older version drops only that version's own tables.
 */
const MIGRATE_TO_5 = `CREATE TABLE IF NOT EXISTS doc_entries (local_id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL CHECK (length(doc_id) BETWEEN 1 AND 160),
    epoch INTEGER NOT NULL CHECK (epoch >= 0), seq INTEGER CHECK (seq IS NULL OR seq >= 0), hash TEXT NOT NULL CHECK (length(hash) = 64),
    author TEXT NOT NULL, bytes BLOB NOT NULL, appended_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS doc_entries_accepted ON doc_entries(doc_id, epoch, seq, local_id) WHERE seq IS NOT NULL;
  CREATE INDEX IF NOT EXISTS doc_entries_pending ON doc_entries(doc_id, epoch, local_id) WHERE seq IS NULL;
  CREATE INDEX IF NOT EXISTS doc_entries_hash ON doc_entries(doc_id, epoch, hash);
  CREATE TABLE IF NOT EXISTS doc_epochs (doc_id TEXT NOT NULL, epoch INTEGER NOT NULL CHECK (epoch >= 0), snapshot_seq INTEGER, snapshot BLOB,
    cursor INTEGER, PRIMARY KEY (doc_id, epoch));
  CREATE TABLE IF NOT EXISTS doc_heads (doc_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL CHECK (last_seq >= 0));`;

/**
 * Each entry takes the database from version i to i + 1, inside one transaction. Entries are only ever appended.
 * Exported so the tests can build a database exactly as an older version left it.
 */
export const STORE_MIGRATIONS: ReadonlyArray<string | ((db: DatabaseSync) => void)> = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   -- the log: accepted events (the truth), and every stored command outcome (the deduplication record)
   CREATE TABLE events (seq INTEGER PRIMARY KEY CHECK (seq >= 1), hash TEXT NOT NULL, type TEXT NOT NULL, command_key TEXT, body TEXT NOT NULL);
   CREATE TABLE outcomes (command_key TEXT PRIMARY KEY, command_hash TEXT NOT NULL, basis_seq INTEGER NOT NULL, status TEXT NOT NULL,
     seq INTEGER REFERENCES events(seq), body TEXT NOT NULL);
   CREATE INDEX outcomes_basis ON outcomes(basis_seq);
   CREATE TABLE snapshots (id INTEGER PRIMARY KEY CHECK (id = 1), head_seq INTEGER NOT NULL, body TEXT NOT NULL);
   -- commands composed on this device, until the host has answered them; a rejected one is kept as a draft
   CREATE TABLE outbox (id TEXT PRIMARY KEY, command_key TEXT UNIQUE, kind TEXT NOT NULL, body BLOB NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'accepted', 'rejected')), attempts INTEGER NOT NULL DEFAULT 0,
     next_at INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER, accepted_seq INTEGER, detail TEXT,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE INDEX outbox_due ON outbox(state, next_at);
   -- events received from the host and not yet applied here
   CREATE TABLE inbox (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, source TEXT NOT NULL, body BLOB NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('pending', 'applied', 'failed')), attempts INTEGER NOT NULL DEFAULT 0,
     lease TEXT, lease_until INTEGER, detail TEXT, received_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE INDEX inbox_due ON inbox(state, seq);
   -- which events each standby has said it holds durably, as merged ranges of sequences
   CREATE TABLE standby_acks (device_id TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, acked_at INTEGER NOT NULL,
     PRIMARY KEY (device_id, from_seq), CHECK (from_seq >= 1 AND to_seq >= from_seq));
   -- live documents: opaque updates and checkpoints (the document package owns what the bytes mean)
   CREATE TABLE doc_updates (id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, epoch INTEGER NOT NULL, project_seq INTEGER NOT NULL,
     author_person TEXT NOT NULL, author_device TEXT NOT NULL, author_agent TEXT, bytes BLOB NOT NULL, received_at INTEGER NOT NULL);
   CREATE INDEX doc_updates_doc ON doc_updates(doc_id, epoch, id);
   CREATE TABLE doc_snapshots (doc_id TEXT NOT NULL, epoch INTEGER NOT NULL, through_id INTEGER NOT NULL, project_seq INTEGER NOT NULL,
     state_vector BLOB, snapshot BLOB NOT NULL, saved_at INTEGER NOT NULL, PRIMARY KEY (doc_id, epoch));
   -- the blob journal: staged (temporary file being written), verified (hash checked, rename next), committed (in place)
   -- pending_ref: the reference the writer asked for, recorded before the rename so a crash after it cannot lose it
   CREATE TABLE blobs (hash TEXT PRIMARY KEY, length INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('staged', 'verified', 'committed')),
     temp_name TEXT, pending_ref TEXT, created_at INTEGER NOT NULL, committed_at INTEGER);
   CREATE TABLE blob_refs (hash TEXT NOT NULL REFERENCES blobs(hash), ref TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (hash, ref));
   CREATE INDEX blob_refs_ref ON blob_refs(ref);
   -- chunked receipt: the manifest, its state, and which chunks are written and checked. temp_name is a random name the
   -- store makes, never one derived from the peer's transfer id, so ids that differ only in case cannot share a file
   CREATE TABLE transfers (id TEXT PRIMARY KEY, hash TEXT NOT NULL, length INTEGER NOT NULL, chunk_size INTEGER NOT NULL, chunk_count INTEGER NOT NULL,
     chunk_digest TEXT, temp_name TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK (state IN ('receiving', 'finishing', 'committed', 'failed', 'cancelled')),
     error TEXT, detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE INDEX transfers_state ON transfers(state, updated_at);
   -- each chunk's expected SHA-256 when the manifest gave them, one row per chunk so a chunk is checked with one lookup
   CREATE TABLE transfer_expected (transfer_id TEXT NOT NULL REFERENCES transfers(id) ON DELETE CASCADE, idx INTEGER NOT NULL, chunk_hash TEXT NOT NULL,
     PRIMARY KEY (transfer_id, idx));
   CREATE TABLE transfer_chunks (transfer_id TEXT NOT NULL REFERENCES transfers(id) ON DELETE CASCADE, idx INTEGER NOT NULL, chunk_hash TEXT NOT NULL,
     PRIMARY KEY (transfer_id, idx));`,
  migrateTo2,
  migrateTo3,
  migrateTo4,
  MIGRATE_TO_5,
];

export type ReadOnlyReason = 'newer-schema' | 'newer-marker' | 'unreadable-marker' | 'other-project' | 'migration-failed';
const REASON_WORDS: Record<ReadOnlyReason, string> = {
  'migration-failed': 'This project\'s data could not be brought up to this version of Lattice Aspect, so it is only read and nothing in it was changed.',
  'newer-schema': 'This project was saved by a newer Lattice Aspect, so this version only reads it. Update Lattice Aspect to work in it.',
  'newer-marker': 'The Shared projects data was written by a newer Lattice Aspect, so this version only reads it. Update Lattice Aspect to work in it.',
  'unreadable-marker': 'The Shared projects data marker could not be read, so nothing is written until it is repaired.',
  'other-project': 'This database belongs to another shared project, so it is only read.',
};

export interface OpenOptions {
  /** Test seams; never set in the engine. */
  faults?: StoreFaults;
  now?: () => number;
}

/** Points where a test makes the store fail as a crash would (no clean-up runs past a SimulatedCrash). */
export interface StoreFaults {
  /** Between the event's row and the outcome's row of a commit. */
  beforeOutcome?: () => void;
  /** At each step of writing a blob: after staging, after verifying, after the rename. */
  blob?: (point: 'staged' | 'verified' | 'renamed') => void;
  /** Before each write of content to disk (a test throws ENOSPC here, or holds the write by returning a promise). */
  write?: (bytes: number) => void | Promise<void>;
  /** Free bytes on the store's disk, in place of the disk's own figure. */
  freeBytes?: () => number;
  /** Awaited while a file is being hashed, after its first piece is read (a test does something in the middle here). */
  hashing?: () => Promise<void>;
}

/** What a fault throws to stand for the process dying: the code that catches it leaves everything as a crash would. */
export class SimulatedCrash extends Error {
  constructor(where: string) { super(`simulated crash at ${where}`); this.name = 'SimulatedCrash'; }
}

export class ProjectDatabase {
  readonly paths: ProjectPaths;
  readonly projectId: string;
  readonly db: DatabaseSync;
  /** The database's own schema version (above STORE_SCHEMA_VERSION when a newer build wrote it). */
  readonly schemaVersion: number;
  readonly readOnlyReason: ReadOnlyReason | null;
  readonly faults: StoreFaults;
  readonly now: () => number;
  private closed = false;

  private constructor(paths: ProjectPaths, projectId: string, db: DatabaseSync, schemaVersion: number, readOnlyReason: ReadOnlyReason | null, o: OpenOptions) {
    this.paths = paths; this.projectId = projectId; this.db = db; this.schemaVersion = schemaVersion; this.readOnlyReason = readOnlyReason;
    this.faults = o.faults ?? {}; this.now = o.now ?? Date.now;
  }

  /**
   * Opens (and on first use creates) the database of `projectId` under `root`. The id is checked before any path is made.
   * An existing file is looked at read-only first, so a newer file is never opened for writing at all. Whatever goes
   * wrong leaves as a coded CollabStoreError (store fix pass 3, item 4): a file SQLite cannot read was a raw
   * ERR_SQLITE_ERROR. A migration that cannot proceed on an existing database opens it read-only (`migration-failed`)
   * instead of failing this and every later open.
   */
  static open(root: string, projectId: string, o: OpenOptions = {}): ProjectDatabase {
    try { return ProjectDatabase.openOrCreate(root, projectId, o); } catch (error) { throw toStoreError(error); }
  }

  private static openOrCreate(root: string, projectId: string, o: OpenOptions): ProjectDatabase {
    const paths = projectPaths(root, projectId);
    const marker = readMarker(paths.root);
    const markerReason: ReadOnlyReason | null = marker.state === 'newer' ? 'newer-marker' : marker.state === 'unreadable' ? 'unreadable-marker' : null;
    const exists = fs.existsSync(paths.db);
    if (exists && !fs.lstatSync(paths.db).isFile()) throw new CollabStoreError('unknown-store', 'The project database is not a plain file, so it is not opened.');
    let found = 0;
    if (exists) {
      const probe = new DatabaseSync(paths.db, { readOnly: true });
      try {
        found = Number((probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
        if (found === 0 && probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().length) {
          throw new CollabStoreError('unknown-store', 'The project database holds tables this store did not make, so it is left as it is.');
        }
      } finally { probe.close(); }
    }
    const reason: ReadOnlyReason | null = found > STORE_SCHEMA_VERSION ? 'newer-schema' : markerReason;
    if (reason) {
      if (!exists) throw new CollabStoreError('read-only', REASON_WORDS[reason]);
      const db = new DatabaseSync(paths.db, { readOnly: true });
      return ProjectDatabase.checked(new ProjectDatabase(paths, projectId, db, found, reason, o));
    }
    // the marker goes down before the first database, so an older build knows to leave this folder alone
    ensureMarker(paths.root);
    fs.mkdirSync(paths.dir, { recursive: true });
    const db = new DatabaseSync(paths.db);
    let shut = false;
    try {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      let version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      while (version < STORE_SCHEMA_VERSION) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const step = STORE_MIGRATIONS[version]!;
          if (typeof step === 'string') db.exec(step); else step(db);
          if (version === 0) {
            const now = String((o.now ?? Date.now)());
            const put = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
            put.run('projectId', projectId); put.run('createdAt', now); put.run('dedupFloor', '0');
          }
          db.exec(`PRAGMA user_version = ${version + 1}`);
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled it back */ }
          // a new database has nothing to read: its failure is the open's. An existing one keeps what it held, read-only
          // at the version it has, so the project can still be shown (and a later build can migrate it) rather than every
          // open failing the same way for good
          if (version === 0) throw error;
          db.close(); shut = true;
          const ro = new DatabaseSync(paths.db, { readOnly: true });
          return ProjectDatabase.checked(new ProjectDatabase(paths, projectId, ro, version, 'migration-failed', o));
        }
        version += 1;
      }
      return ProjectDatabase.checked(new ProjectDatabase(paths, projectId, db, version, null, o));
    } catch (error) { if (!shut) db.close(); throw error; }
  }

  /** A database copied in under another project's id is only read: its rows are another project's history. */
  private static checked(store: ProjectDatabase): ProjectDatabase {
    let owner: string | undefined;
    try { owner = (store.db.prepare("SELECT value FROM meta WHERE key = 'projectId'").get() as { value: string } | undefined)?.value; } catch { owner = undefined; }
    if (owner !== undefined && owner !== store.projectId && !store.readOnlyReason) {
      store.db.close();
      const db = new DatabaseSync(store.paths.db, { readOnly: true });
      return new ProjectDatabase(store.paths, store.projectId, db, store.schemaVersion, 'other-project', { faults: store.faults, now: store.now });
    }
    return store;
  }

  get readOnly(): boolean { return this.readOnlyReason !== null; }
  get readOnlyWords(): string | undefined { return this.readOnlyReason ? REASON_WORDS[this.readOnlyReason] : undefined; }
  get isClosed(): boolean { return this.closed; }

  /** Throws `read-only` when this database must not be written. Every write path calls it first. */
  writable(): void {
    if (this.closed) throw new CollabStoreError('unknown-store', 'The project store is closed.');
    if (this.readOnlyReason) throw new CollabStoreError('read-only', REASON_WORDS[this.readOnlyReason]);
  }

  /** One write transaction; anything thrown inside rolls every row of it back. */
  transaction<T>(fn: () => T): T {
    this.writable();
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { try { this.db.exec('ROLLBACK'); } catch { /* SQLite already rolled it back */ } throw error; }
  }

  meta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
