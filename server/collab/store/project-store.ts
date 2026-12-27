import fs from 'node:fs';
import path from 'node:path';
import { BlobStore, type BlobLimits, type ReconcileReport } from './blobs.js';
import { ProjectDatabase, STORE_SCHEMA_VERSION, type OpenOptions } from './database.js';
import { DocLog, type DocLimits } from './doc-log.js';
import { DocEntryLog } from './doc-entries.js';
import { SqliteLogStore } from './log-store.js';
import { CollabStoreError, ensureMarker, isAsyncMethod, projectPaths, readMarker, toStoreError, type ProjectPaths } from './paths.js';
import { ProjectLock } from './process-lock.js';
import { ProjectQueues, type QueueLimits } from './queues.js';
import { KeyValueRows, ReplicaRows, type ReplicaLimits } from './replica-rows.js';

/**
 * Everything the engine keeps for one shared project, opened together (package 1C): the log store the core's ProjectLog
 * runs on, the outbox and inbox, the documents' update log and the blob store, all on one database file. Opening it for
 * writing reconciles what a crash interrupted in the blob journal before anything else can use it; a read-only store
 * (newer data, decision 2) reconciles nothing, since that would be a write.
 *
 * One store per project per process (store fix pass 3, item 5). The engine opens a project from more than one place (the
 * `store.open` op and the binding, which also opens a project briefly to read it), and each open used to make its own
 * database connection and run crash recovery again, against a copy already in use: recovery discards staged rows, deletes
 * the temporary files of uploads in progress and puts finishing transfers back to receiving. Now a registry keyed by the
 * project's database path shares one store: the first `open` opens the database, takes the project's process lock
 * (process-lock.ts: a second process is refused `store-busy`) and runs crash recovery; every later `open` gets a handle on
 * the same store, with no recovery. Each handle's `close` releases that handle once (a second close of the same handle
 * does nothing), and the database closes and the lock is released when the last handle is closed.
 *
 * Store fix pass 4. A handle that was closed refuses every call (`unknown-store`), whatever other handles remain: each
 * handle reaches the shared parts through views of its own (`handleView`), which stop at its close, so code holding a
 * closed handle can no longer write through a store another part keeps open. Calls already running when the handle closes
 * finish. Limits are set at the one open that opens the store: a later open that passes a limit with another value is
 * refused `options-mismatch` naming each difference (one that passes none, or the same values, is fine). And a project's
 * folder is removed through `ProjectStore.destroy`, never by deleting it: closing a handle no longer means the database
 * is closed, so `destroy` refuses while any handle is open in this process, takes the process lock so no other process
 * opens it meanwhile, and removes the folder with retries, reporting what it could not remove.
 */

export interface ProjectStoreOptions extends OpenOptions {
  blobs?: Partial<BlobLimits>;
  queues?: Partial<QueueLimits>;
  docs?: Partial<DocLimits>;
  replica?: Partial<ReplicaLimits>;
}

/** What the engine reports of an open store (the store.status op). */
export interface ProjectStoreStatus {
  projectId: string;
  path: string;
  schemaVersion: number;
  codeVersion: number;
  readOnly: boolean;
  readOnlyReason?: string;
  eventCount: number;
  lastSeq: number;
  blobCount: number;
  blobBytes: number;
  pendingOutbox: number;
}

/** The one open store of a project in this process, shared by every handle on it. */
interface StoreCore {
  key: string;
  database: ProjectDatabase;
  log: SqliteLogStore;
  queues: ProjectQueues;
  docs: DocLog;
  blobs: BlobStore;
  replica: ReplicaRows;
  keyValue: KeyValueRows;
  docEntries: DocEntryLog;
  reconciled: ReconcileReport | null;
  lock: ProjectLock | null;
  handles: number;
}

const cores = new Map<string, StoreCore>();
const opening = new Map<string, Promise<StoreCore>>();
/** Projects whose folder is being removed by `destroy`: an open is refused until it ends. */
const destroying = new Set<string>();

/** One key per database file: resolved, and folded to one case on Windows, where `C:\A` and `c:\a` are the same folder. */
const registryKey = (file: string) => { const p = path.resolve(file); return process.platform === 'win32' ? p.toLowerCase() : p; };

const closedHandle = () => new CollabStoreError('unknown-store', 'This handle on the project store was closed.');

/** Whether `prop` is a getter somewhere on `obj`'s prototype chain (reading it runs code against the store). */
function isAccessor(obj: object, prop: string): boolean {
  for (let o: object | null = obj; o; o = Object.getPrototypeOf(o) as object | null) {
    const d = Object.getOwnPropertyDescriptor(o, prop);
    if (d) return typeof d.get === 'function';
  }
  return false;
}

/**
 * A handle's view of one shared part of the store. Methods run on the part itself (so a call already running is not cut
 * off by the close of the handle that started it), and once the handle is closed every method and getter is refused with
 * `unknown-store`: a method that answers with a promise is refused with a rejected one, as its caller awaits it. Plain
 * fields (a part's `limits`, the database's `paths`) stay readable.
 */
function handleView<T extends object>(part: T, released: () => boolean): T {
  const methods = new Map<string, (...args: unknown[]) => unknown>();
  return new Proxy(part, {
    get(target, prop) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop, target);
      if (released() && isAccessor(target, prop)) throw closedHandle();
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      let method = methods.get(prop);
      if (!method) {
        const async = isAsyncMethod(value);
        method = (...args: unknown[]) => {
          if (released()) { if (async) return Promise.reject(closedHandle()); throw closedHandle(); }
          return (Reflect.get(target, prop, target) as (...a: unknown[]) => unknown).apply(target, args);
        };
        methods.set(prop, method);
      }
      return method;
    },
  });
}

type LimitGroup = 'blobs' | 'queues' | 'docs' | 'replica';

/** Each limit a later open passes with a value other than the one the open store keeps, worded as `group.name`. */
function limitDifferences(core: StoreCore, o: ProjectStoreOptions): string[] {
  const kept: Record<LimitGroup, object> = { blobs: core.blobs.limits, queues: core.queues.limits, docs: core.docs.limits, replica: core.replica.limits };
  const out: string[] = [];
  for (const group of Object.keys(kept) as LimitGroup[]) {
    const asked = o?.[group];
    if (!asked || typeof asked !== 'object') continue;
    const have = kept[group] as Record<string, unknown>;
    for (const [name, value] of Object.entries(asked)) {
      if (value === undefined || Object.is(have[name], value)) continue;
      out.push(`${group}.${name} is ${String(have[name])}, this open asked for ${String(value)}`);
    }
  }
  return out;
}

/** Removes one path, trying again while Windows still holds it (a scanner, an indexer, a handle just closed). */
async function removeWithRetries(target: string, o: { dirOnly?: boolean } = {}): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      // the folder itself goes only once empty: a file another process put there meanwhile is reported, not deleted
      if (o.dirOnly) fs.rmdirSync(target); else fs.rmSync(target, { recursive: true, force: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      if (attempt >= 5) return false;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

async function openCore(root: string, projectId: string, paths: ProjectPaths, key: string, o: ProjectStoreOptions): Promise<StoreCore> {
  let lock: ProjectLock | null = null;
  try {
    // a folder this build may write is locked before the database is opened, so not even a migration runs beside
    // another process; a folder only read (a newer or unreadable marker) is not written at all, the lock included
    const marker = readMarker(paths.root).state;
    if (marker === 'absent' || marker === 'current') {
      ensureMarker(paths.root);
      fs.mkdirSync(paths.dir, { recursive: true });
      lock = ProjectLock.take(paths.dir);
    }
    const database = ProjectDatabase.open(root, projectId, o);
    try {
      const blobs = new BlobStore(database, o.blobs);
      const reconciled = database.readOnly ? null : await blobs.reconcile();
      return {
        key, database, log: new SqliteLogStore(database), queues: new ProjectQueues(database, o.queues), docs: new DocLog(database, o.docs), blobs,
        replica: new ReplicaRows(database, o.replica), keyValue: new KeyValueRows(database), docEntries: new DocEntryLog(database), reconciled, lock, handles: 0,
      };
    } catch (error) { database.close(); throw error; }
  } catch (error) {
    lock?.release();
    throw toStoreError(error);
  }
}

export class ProjectStore {
  readonly database: ProjectDatabase;
  readonly log: SqliteLogStore;
  readonly queues: ProjectQueues;
  readonly docs: DocLog;
  readonly blobs: BlobStore;
  /** A replica's copy, cursor and commands (package 2D's fix pass: the session layer's `ReplicaStore` sits on it). */
  readonly replica: ReplicaRows;
  /** Small named documents other engine parts keep beside the project. */
  readonly keyValue: KeyValueRows;
  /** The shared documents' update log as the document layer keeps it (schema 5; package 4C). */
  readonly docEntries: DocEntryLog;
  /** What the crash recovery did when the store was first opened in this process, or null for a read-only store. */
  readonly reconciled: ReconcileReport | null;
  private readonly core: StoreCore;
  private released = false;

  private constructor(core: StoreCore) {
    this.core = core;
    const released = () => this.released;
    this.database = handleView(core.database, released);
    this.log = handleView(core.log, released);
    this.queues = handleView(core.queues, released);
    this.docs = handleView(core.docs, released);
    this.blobs = handleView(core.blobs, released);
    this.replica = handleView(core.replica, released);
    this.keyValue = handleView(core.keyValue, released);
    this.docEntries = handleView(core.docEntries, released);
    this.reconciled = core.reconciled;
  }

  /**
   * A handle on the project's store: opened (with crash recovery) by the first caller in this process, shared after.
   * The limits in `o` are set by the open that opens the store; a later open passing a limit with another value is
   * refused `options-mismatch`. While `destroy` removes the project's folder an open is refused `store-busy`.
   */
  static async open(root: string, projectId: string, o: ProjectStoreOptions = {}): Promise<ProjectStore> {
    let paths: ProjectPaths;
    try { paths = projectPaths(root, projectId); } catch (error) { throw toStoreError(error); }
    const key = registryKey(paths.db);
    for (;;) {
      if (destroying.has(key)) throw new CollabStoreError('store-busy', 'This shared project\'s folder is being removed, so it is not opened.');
      const have = cores.get(key);
      if (have) {
        // a limit silently ignored would leave the caller believing it applies: refused, naming each difference
        const differences = limitDifferences(have, o);
        if (differences.length) throw new CollabStoreError('options-mismatch', `This shared project's store is already open in this process with other limits (${differences.join('; ')}). Limits are set by the open that opens the store.`);
        have.handles += 1;
        return new ProjectStore(have);
      }
      const pending = opening.get(key);
      // another caller is opening it: wait, then take a handle on what it opened (or try again if its open failed)
      if (pending) { await pending.catch(() => undefined); continue; }
      const p: Promise<StoreCore> = openCore(root, projectId, paths, key, o)
        .then((core) => { core.handles += 1; cores.set(key, core); return core; })
        .finally(() => { if (opening.get(key) === p) opening.delete(key); });
      opening.set(key, p);
      return new ProjectStore(await p);
    }
  }

  /** How many open handles share the store of `projectId` under `root` in this process (0 when it is not open). */
  static handles(root: string, projectId: string): number {
    return cores.get(registryKey(projectPaths(root, projectId).db))?.handles ?? 0;
  }

  /**
   * Removes a project's folder: its database, its content and its lock. The only way a project's folder should be
   * removed, since closing a handle does not mean the database is closed. Refused `store-open` while any handle on the
   * project is open (or opening) in this process, and `store-busy` while another process holds it; an open in this
   * process is refused while it runs. It takes the project's process lock, so no other process can open the project while
   * its files go, removes everything but the lock with retries, then lets the lock go and removes the lock files and the
   * folder (the folder only if it is then empty). `existed` says whether there was a folder; `left` lists what could not
   * be removed (empty when all of it went).
   */
  static async destroy(root: string, projectId: string): Promise<{ existed: boolean; left: string[] }> {
    let paths: ProjectPaths;
    try { paths = projectPaths(root, projectId); } catch (error) { throw toStoreError(error); }
    const key = registryKey(paths.db);
    const open = cores.get(key);
    if (open || opening.has(key)) throw new CollabStoreError('store-open', `This shared project is open in this process${open ? ` (${open.handles} handle${open.handles === 1 ? '' : 's'})` : ''}; every handle is closed before its folder is removed.`);
    if (destroying.has(key)) throw new CollabStoreError('store-busy', 'This shared project\'s folder is already being removed.');
    destroying.add(key);
    try {
      let stat: fs.Stats;
      try { stat = fs.lstatSync(paths.dir); } catch { return { existed: false, left: [] }; }
      // a link or junction in the project's place leads somewhere else: its target is never emptied
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new CollabStoreError('store-busy', 'This shared project\'s folder is a link to another place, so it is not removed.');
      let lock: ProjectLock;
      try { lock = ProjectLock.take(paths.dir); } catch (error) { throw toStoreError(error); }
      const left: string[] = [];
      // store.lock, its identity file and the journal SQLite keeps open beside it in exclusive mode
      const isLockFile = (name: string) => name.startsWith('store.lock');
      try {
        for (const name of fs.readdirSync(paths.dir)) {
          if (isLockFile(name)) continue;
          const target = path.join(paths.dir, name);
          if (!(await removeWithRetries(target))) left.push(target);
        }
      } finally { lock.release(); }
      // the lock files go last, once the lock is let go (Windows does not delete a file that is held open)
      let rest: string[] = [];
      try { rest = fs.readdirSync(paths.dir).filter(isLockFile); } catch { rest = []; }
      for (const name of rest) { const target = path.join(paths.dir, name); if (!(await removeWithRetries(target))) left.push(target); }
      if (!left.length && !(await removeWithRetries(paths.dir, { dirOnly: true }))) left.push(paths.dir);
      return { existed: true, left };
    } finally { destroying.delete(key); }
  }

  get projectId(): string { return this.database.projectId; }
  get readOnly(): boolean { return this.database.readOnly; }
  /** Whether this handle was closed (the store itself may still be open for other handles). */
  get closed(): boolean { return this.released; }

  status(): ProjectStoreStatus {
    if (this.released) throw closedHandle();
    const counts = this.blobs.counts();
    const words = this.database.readOnlyWords;
    return {
      projectId: this.database.projectId,
      path: this.database.paths.db,
      schemaVersion: this.database.schemaVersion,
      codeVersion: STORE_SCHEMA_VERSION,
      readOnly: this.database.readOnly,
      ...(words ? { readOnlyReason: words } : {}),
      eventCount: this.log.eventCount,
      lastSeq: this.log.lastSeq(),
      blobCount: counts.blobs,
      blobBytes: counts.bytes,
      // the replica's commands have their own table since schema 2; both are this device's work waiting for the host
      pendingOutbox: this.queues.pendingOutboxCount() + this.replica.pendingCommandCount(),
    };
  }

  /** Releases this handle; the last handle's release closes the database and lets the process lock go. */
  close(): void {
    if (this.released) return;
    this.released = true;
    const core = this.core;
    core.handles -= 1;
    if (core.handles > 0) return;
    if (cores.get(core.key) === core) cores.delete(core.key);
    try { core.database.close(); } finally { core.lock?.release(); }
  }
}
