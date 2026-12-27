import fs from 'node:fs';
import path from 'node:path';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { writeFileDurable } from '../../lib/durable-write.js';
import { collabSchemaMarker, collabSchemaTooNew, COLLAB_STORE } from '../engine/data-schema.js';

/**
 * Where the Shared projects store keeps its files (docs/collab/ARCHITECTURE.md, decisions 2 and 3; package 1C). The root
 * is a parameter: the engine passes `<data folder>/collab`, tests pass a temporary folder. Nothing here ever builds a path
 * from an id it has not checked first, so a peer's project id can never name a folder outside the root.
 *
 *   <root>/schema.json                               the rollback marker (engine/data-schema.ts), written once
 *   <root>/projects/<sharedProjectId>/project.sqlite  the project's database (and its -wal and -shm files)
 *   <root>/projects/<sharedProjectId>/blobs/<aa>/<sha256>   committed content
 *   <root>/projects/<sharedProjectId>/blobs/.staging/      content being received or written, never referenced
 */

/** Every refusal the store gives has one of these codes and words a person can read. */
export type CollabStoreErrorCode =
  | 'bad-id' | 'bad-root' | 'read-only' | 'unknown-store' | 'too-large' | 'outbox-full' | 'inbox-full' | 'lease-lost' | 'unknown-item'
  | 'oversize' | 'quota' | 'disk-space' | 'disk-full' | 'length-mismatch' | 'hash-mismatch' | 'chunk-length' | 'chunk-corrupt'
  | 'bad-index' | 'unknown-transfer' | 'transfer-state' | 'too-many-transfers' | 'not-committed' | 'bad-manifest' | 'too-many-standbys'
  | 'bad-value' | 'store-failed' | 'hash-budget' | 'write-timeout' | 'store-busy' | 'store-open' | 'options-mismatch' | 'too-many-refs';

export class CollabStoreError extends Error {
  readonly code: CollabStoreErrorCode;
  constructor(code: CollabStoreErrorCode, message: string, o: { cause?: unknown } = {}) {
    super(message, o.cause === undefined ? undefined : { cause: o.cause });
    this.name = 'CollabStoreError';
    this.code = code;
  }
}

/**
 * Turns whatever a store call threw into a CollabStoreError, so a caller (and the peer whose value reached it) never sees
 * a raw SQLite message or a type error from deep inside a statement. A refused constraint or a value SQLite cannot bind
 * is `bad-value`; anything else SQLite reports is `store-failed`. A simulated crash (a test seam) passes untouched,
 * since the tests that use it depend on it reaching them as it was thrown.
 */
export function toStoreError(error: unknown): unknown {
  if (error instanceof CollabStoreError) return error;
  if (error instanceof Error && error.name === 'SimulatedCrash') return error;
  const code = (error as { code?: unknown } | null)?.code;
  const errcode = Number((error as { errcode?: unknown } | null)?.errcode);
  // SQLite's primary result code 19 is SQLITE_CONSTRAINT (CHECK, NOT NULL, UNIQUE): the value was refused, not the disk
  if (code === 'ERR_SQLITE_ERROR' && (errcode & 0xff) === 19) return new CollabStoreError('bad-value', 'A value given to the project store is not one it keeps; nothing was saved.', { cause: error });
  if (code === 'ERR_SQLITE_ERROR') return new CollabStoreError('store-failed', 'The project store could not complete this; nothing was saved.', { cause: error });
  // node:sqlite says ERR_INVALID_STATE for a statement on a database that was closed: the store is closed, said with its code
  if (code === 'ERR_INVALID_STATE') return new CollabStoreError('unknown-store', 'The project store is closed.', { cause: error });
  if (error instanceof TypeError || error instanceof RangeError || code === 'ERR_INVALID_ARG_TYPE' || code === 'ERR_INVALID_ARG_VALUE') {
    return new CollabStoreError('bad-value', 'A value given to the project store is not of the kind it takes; nothing was saved.', { cause: error });
  }
  return new CollabStoreError('store-failed', 'The project store could not complete this; nothing was saved.', { cause: error });
}

/**
 * Wraps every method of a store class so anything it throws leaves as a CollabStoreError (`toStoreError`). The explicit
 * checks in each method give the precise code and words; this is the net under them, so a value nobody thought to check
 * still cannot surface a raw SQLite error. A method that returns a promise has its rejection converted the same way
 * (store fix pass 3: the blob store's methods are asynchronous, and a Windows file error such as EBUSY inside a hash
 * shared by many callers reached every one of them raw). Accessors are left alone.
 */
export function guardStoreMethods(cls: { prototype: object }): void {
  const proto = cls.prototype as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor') continue;
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (!d || typeof d.value !== 'function') continue;
    const fn = d.value as (...args: unknown[]) => unknown;
    const guarded = function guarded(this: unknown, ...args: unknown[]) {
      let value: unknown;
      try { value = fn.apply(this, args); } catch (error) { throw toStoreError(error); }
      if (value instanceof Promise) return value.catch((error: unknown) => { throw toStoreError(error); });
      return value;
    };
    // the wrapper is a plain function, so it carries whether the method it wraps answers with a promise: a closed handle
    // (project-store.ts) then refuses that method with a rejected promise, as a caller awaiting it expects
    Object.defineProperty(guarded, ASYNC_METHOD, { value: isAsyncMethod(fn) });
    Object.defineProperty(proto, name, { ...d, value: guarded });
  }
}

const ASYNC_METHOD = Symbol('collab.store.async-method');

/** Whether a store method answers with a promise: declared `async`, or a guarded wrapper of one. */
export function isAsyncMethod(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  const marked = (fn as unknown as Record<symbol, unknown>)[ASYNC_METHOD];
  if (typeof marked === 'boolean') return marked;
  return fn.constructor?.name === 'AsyncFunction';
}

export const isSharedProjectId = (id: unknown): id is string => typeof id === 'string' && SHARED_PROJECT_ID_RE.test(id);

/** Throws `bad-id` unless `id` is a shared project id (`sp_` and 32 lower-case hex), the only shape that names a folder. */
export function checkProjectId(id: unknown): string {
  if (!isSharedProjectId(id)) throw new CollabStoreError('bad-id', 'That is not a shared project id, so no folder is opened for it.');
  return id;
}

export function checkRoot(root: unknown): string {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.startsWith('\\\\') || root.startsWith('//')) throw new CollabStoreError('bad-root', 'The store needs an absolute local folder.');
  return path.resolve(root);
}

export interface ProjectPaths { root: string; dir: string; db: string; blobs: string; staging: string }

/** The paths of one project, after checking the id and that the result stays inside the root. */
export function projectPaths(root: string, projectId: string): ProjectPaths {
  const base = checkRoot(root);
  const id = checkProjectId(projectId);
  const projects = path.join(base, 'projects');
  const dir = path.join(projects, id);
  // the id's shape already rules this out; the check stays so a later change to the id rule cannot open a hole
  if (path.dirname(dir) !== projects) throw new CollabStoreError('bad-id', 'That project id does not name a folder inside the store.');
  const blobs = path.join(dir, 'blobs');
  return { root: base, dir, db: path.join(dir, 'project.sqlite'), blobs, staging: path.join(blobs, '.staging') };
}

export const markerFile = (root: string) => path.join(checkRoot(root), 'schema.json');

export type MarkerState = { state: 'absent' } | { state: 'current' } | { state: 'newer'; minReader: number } | { state: 'unreadable' };

/** What the marker on disk says about this build: absent, readable by it, written by a build it must not write over, or unreadable. */
export function readMarker(root: string): MarkerState {
  let text: string;
  try { text = fs.readFileSync(markerFile(root), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable' };
  }
  let found: unknown;
  try { found = JSON.parse(text); } catch { return { state: 'unreadable' }; }
  if (!found || typeof found !== 'object' || (found as { store?: unknown }).store !== COLLAB_STORE) return { state: 'unreadable' };
  if (collabSchemaTooNew(found)) return { state: 'newer', minReader: Number((found as { minReader: number }).minReader) };
  return { state: 'current' };
}

/**
 * Writes the marker when there is none, before the first project database is created, so an older build that does not
 * know this folder leaves it alone. An existing marker is never rewritten: it is only ever raised by a newer build, and
 * this build keeps minReader at 1 (engine/data-schema.ts says why).
 */
export function ensureMarker(root: string, now: Date = new Date()): MarkerState {
  const found = readMarker(root);
  if (found.state !== 'absent') return found;
  writeFileDurable(markerFile(root), `${JSON.stringify(collabSchemaMarker(now), null, 2)}\n`);
  return { state: 'current' };
}

/** A content hash as the blob store names files: 64 lower-case hex characters. */
export const SHA256_RE = /^[0-9a-f]{64}$/;
/**
 * A transfer or queue item id: short letters, digits, dashes and underscores. It is a database key only: no file is ever
 * named from it (Windows folds case, so `Twin` and `twin` would be one file), only from hex digests and random names the
 * store makes itself.
 */
export const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function blobFile(paths: ProjectPaths, hash: string): string {
  if (!SHA256_RE.test(hash)) throw new CollabStoreError('bad-id', 'That is not a SHA-256 content hash.');
  return path.join(paths.blobs, hash.slice(0, 2), hash);
}
