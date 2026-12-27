import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { ConflictProposal, DocActor, DocumentId, TextFormat } from '../../../shared/collab/documents.js';
import { writeFileDurableAsync, type DurableWriteOptions } from '../../lib/durable-write.js';
import type { TextEdit } from './docs-adapter.js';

/**
 * The bridge's three ports (package 4B). The bridge has no network and imports no engine: the engine side supplies the
 * document port, the caller supplies a clock (tests jump it), and file work goes through a file-system port whose default
 * is Node's own `fs` and the repository's durable write. Tests wrap the file-system port to inject faults (a locked file,
 * a full disk, a kill between writing a file and recording it).
 */

/** The project's view of one document, as the engine holds it. */
export interface DocumentView {
  docId: DocumentId;
  epoch: number;
  revision: number;
  /** 'versioned-only' documents are never live-bridged; `text` is then null. */
  state: 'live' | 'deleted' | 'versioned-only';
  text: string | null;
  /** SHA-256 of `text` (UTF-8), as 4A's textHash. */
  hash: string | null;
  format: TextFormat | null;
  /** SHA-256 of the bytes as they would be on disk, when the project knows them (versioned-only files always). */
  contentHash: string | null;
}

/** An external save turned into text edits against the revision the bridge read. */
export interface ExternalChange {
  docId: DocumentId;
  path: string;
  /** The local person on this device: an external tool's save is theirs. */
  actor: DocActor;
  origin: 'external-tool';
  edits: TextEdit[];
  /** The text hash the edits apply to; a document that moved since refuses them (`moved`) and the bridge reconciles again. */
  expectHash: string;
  /** The document's text after the edits and its hash. */
  text: string;
  hash: string;
  /** Set when the save changed the file's encoding or newline style, so the next write keeps the new one. */
  format: TextFormat | null;
  /** 'merged' when the save was three-way merged with changes the document already had. */
  kind: 'applied' | 'merged';
}

export type SubmitResult =
  | { status: 'accepted'; revision: number; text: string; hash: string }
  | { status: 'moved' }
  | { status: 'refused'; reason: string };

/** Content the bridge does not live-bridge (versioned-only or too large): reported for the artifact path to transfer. */
export interface ArtifactReport {
  docId: DocumentId | null;
  path: string;
  hash: string;
  size: number;
}

/** What the project sends the bridge to project to disk. */
export type ProjectChange =
  | { kind: 'change'; docId: DocumentId }
  | { kind: 'rename'; docId: DocumentId; from: string; to: string }
  | { kind: 'delete'; docId: DocumentId; path: string };

/**
 * The document port: what the engine side supplies. Every call may be async. The bridge never assumes an order between
 * a `subscribe` notification and its own submissions: on a change it reads `current` again.
 */
export interface DocumentPort {
  current(docId: DocumentId): Promise<DocumentView | null>;
  submitExternalChange(change: ExternalChange): Promise<SubmitResult>;
  submitProposal(input: { path: string; actor: DocActor; proposal: ConflictProposal }): Promise<{ status: 'recorded' | 'refused'; reason?: string }>;
  reportArtifact(report: ArtifactReport): Promise<void>;
  /** Accepted changes to project to disk. Returns the unsubscribe. */
  subscribe(listener: (change: ProjectChange) => void): () => void;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface FileStats {
  size: number;
  mtimeMs: number;
  ino: number;
  dev: number;
  /** Optional: the permission bits. A file with no write bit (on Windows, the read-only attribute) is held, never retried. */
  mode?: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/**
 * A directory entry's exact identity, without following a link: the volume and the file id as decimal strings (Node's
 * stat with `bigint`, since an NTFS file id does not fit a JavaScript number), with its size and modification time.
 */
export interface FileIdentity {
  dev: string;
  ino: string;
  size: number;
  mtimeMs: number;
}

export interface DirEntryLike {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface WatchHandle {
  close(): void;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/** The file system as the bridge uses it. Every call is async except `watch`, which only registers. */
export interface FsPort {
  lstat(file: string): Promise<FileStats>;
  stat(file: string): Promise<FileStats>;
  realpath(file: string): Promise<string>;
  readdir(dir: string): Promise<DirEntryLike[]>;
  /**
   * The file, or with `maxBytes` at most that many bytes plus one: a file that grew past the limit after it was looked at
   * is never read whole into memory (the caller sees the extra byte and treats the file as changed). Node opens files on
   * Windows with read, write and delete sharing, so an editor holding it is tolerated.
   */
  readFile(file: string, maxBytes?: number): Promise<Uint8Array>;
  writeDurable(file: string, data: Uint8Array, opts: DurableWriteOptions): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** A hard link: fails with EEXIST when `to` exists, so a move made of link-then-remove never replaces a file. */
  link(from: string, to: string): Promise<void>;
  /** Creates an empty file, failing with EEXIST when the name is taken (the fallback placeholder for a no-replace move). */
  createExclusive(file: string): Promise<void>;
  /** Removes one file, or a link itself (never what it points to). */
  remove(file: string): Promise<void>;
  /** Creates folders recursively: only for the bridge's own state folder. */
  mkdir(dir: string): Promise<void>;
  /** Creates one folder level, failing with EEXIST when the name is taken: how the bridge makes folders in a checkout. */
  mkdirOne(dir: string): Promise<void>;
  /** SHA-256 and size of a file read as a stream, for files too large to hold in memory. */
  hashFile(file: string): Promise<{ hash: string; size: number }>;
  watch(root: string, listener: (event: string, filename: string | null) => void): WatchHandle;
  /**
   * Optional: the entry's exact identity (see `FileIdentity`). Without it the bridge uses `lstat`'s numbers, whose file id
   * can lose precision on NTFS; the bridge only uses it to tell a file it created from one that was already there.
   */
  identify?(file: string): Promise<FileIdentity>;
}

/** At most `maxBytes + 1` bytes: sized from the file's length when opened, so a small file costs a small buffer. */
async function readBounded(file: string, maxBytes: number): Promise<Uint8Array> {
  const fd = await fs.promises.open(file, 'r');
  try {
    const { size } = await fd.stat();
    const cap = Math.min(size, maxBytes) + 1;
    const buf = Buffer.alloc(cap);
    let n = 0;
    while (n < cap) {
      const { bytesRead } = await fd.read(buf, n, cap - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, n);
  } finally { await fd.close(); }
}

export const nodeFs: FsPort = {
  lstat: (file) => fs.promises.lstat(file),
  stat: (file) => fs.promises.stat(file),
  realpath: (file) => fs.promises.realpath(file),
  readdir: (dir) => fs.promises.readdir(dir, { withFileTypes: true }),
  readFile: async (file, maxBytes) => (maxBytes === undefined ? new Uint8Array(await fs.promises.readFile(file)) : readBounded(file, maxBytes)),
  writeDurable: (file, data, opts) => writeFileDurableAsync(file, data, opts),
  rename: (from, to) => fs.promises.rename(from, to),
  link: (from, to) => fs.promises.link(from, to),
  createExclusive: async (file) => { const fd = await fs.promises.open(file, 'wx'); await fd.close(); },
  remove: (file) => fs.promises.unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; }),
  mkdir: async (dir) => { await fs.promises.mkdir(dir, { recursive: true }); },
  mkdirOne: (dir) => fs.promises.mkdir(dir),
  hashFile: (file) => new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let size = 0;
    fs.createReadStream(file).on('data', (chunk) => { hash.update(chunk); size += chunk.length; }).on('error', reject).on('end', () => resolve({ hash: hash.digest('hex'), size }));
  }),
  watch: (root, listener) => fs.watch(root, { recursive: true, persistent: false }, (event, filename) => listener(event, filename === null ? null : String(filename))),
  identify: async (file) => {
    const st = await fs.promises.lstat(file, { bigint: true });
    return { dev: String(st.dev), ino: String(st.ino), size: Number(st.size), mtimeMs: Number(st.mtimeMs) };
  },
};
