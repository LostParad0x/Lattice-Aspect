import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { ConflictProposal, DocActor, DocumentId, TextFormat } from '../../../../shared/collab/documents.js';
import { DiskBridge, type BridgeTiming, type DiskBridgeOptions } from '../bridge.js';
import { nodeFs, systemClock, type ArtifactReport, type Clock, type DocumentPort, type DocumentView, type ExternalChange, type FsPort, type ProjectChange, type SubmitResult } from '../ports.js';

/**
 * Stand-ins for the bridge's tests: an in-memory document port, a file-system port that injects faults and counts
 * watchers, a clock that can jump, and real folders under the test file's own TEMP (server/__tests__/temp-sandbox.ts).
 */

export const sha = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex');
export const LF: TextFormat = { encoding: 'utf-8', newline: 'lf', finalNewline: true, indentation: { kind: 'none', width: null } };
export const ME: DocActor = { personId: `pid1_${'A'.repeat(43)}`, deviceId: `12D3KooW${'B'.repeat(44)}` };
export const docId = (n: number): DocumentId => `doc_${n.toString(16).padStart(32, '0')}`;
export const lines = (...xs: string[]): string => xs.map((x) => `${x}\n`).join('');

/** The engine side, in memory: documents with text and revision, recording what the bridge submits. */
export class FakeDocs implements DocumentPort {
  readonly docs = new Map<DocumentId, DocumentView>();
  readonly submitted: ExternalChange[] = [];
  readonly proposals: { path: string; actor: DocActor; proposal: ConflictProposal }[] = [];
  readonly artifacts: ArtifactReport[] = [];
  private readonly listeners = new Set<(c: ProjectChange) => void>();
  /** Called after an accepted external change, so a test can act as another peer's formatter. */
  afterSubmit: ((change: ExternalChange) => void) | null = null;

  add(id: DocumentId, text: string, format: TextFormat = LF): void {
    this.docs.set(id, { docId: id, epoch: 1, revision: 1, state: 'live', text, hash: sha(text), format, contentHash: null });
  }

  addVersioned(id: DocumentId, contentHash: string): void {
    this.docs.set(id, { docId: id, epoch: 1, revision: 1, state: 'versioned-only', text: null, hash: null, format: null, contentHash });
  }

  /** A change accepted from another member; `notify: false` leaves it unprojected, as if its notification were still on the way. */
  set(id: DocumentId, text: string, opts: { notify?: boolean } = {}): void {
    const d = this.docs.get(id)!;
    this.docs.set(id, { ...d, revision: d.revision + 1, text, hash: sha(text) });
    if (opts.notify !== false) this.notify({ kind: 'change', docId: id });
  }

  notify(change: ProjectChange): void { for (const l of this.listeners) l(change); }

  text(id: DocumentId): string { return this.docs.get(id)!.text!; }

  async current(id: DocumentId): Promise<DocumentView | null> {
    const d = this.docs.get(id);
    return d ? { ...d } : null;
  }

  async submitExternalChange(change: ExternalChange): Promise<SubmitResult> {
    const d = this.docs.get(change.docId)!;
    if (d.hash !== change.expectHash) return { status: 'moved' };
    let text = d.text!;
    for (const e of [...change.edits].sort((a, b) => b.from - a.from)) text = text.slice(0, e.from) + e.insert + text.slice(e.to);
    expect(text).toBe(change.text);
    this.submitted.push(change);
    const next = { ...d, revision: d.revision + 1, text, hash: sha(text), format: change.format ?? d.format };
    this.docs.set(change.docId, next);
    this.afterSubmit?.(change);
    return { status: 'accepted', revision: next.revision, text, hash: next.hash! };
  }

  async submitProposal(input: { path: string; actor: DocActor; proposal: ConflictProposal }): Promise<{ status: 'recorded' }> {
    this.proposals.push(input);
    return { status: 'recorded' };
  }

  async reportArtifact(report: ArtifactReport): Promise<void> { this.artifacts.push(report); }

  subscribe(listener: (c: ProjectChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  get subscribers(): number { return this.listeners.size; }
}

export interface Faults {
  /** readFile of a path ending with this throws this code while set. */
  lock?: { suffix: string; code: string } | null;
  /** readFile of a path ending with this returns only the first half of the bytes, this many more times. */
  partial?: { suffix: string; times: number } | null;
  /** writeDurable of a path ending with this throws this code. */
  writeError?: { suffix: string; code: string } | null;
  /** After a durable write of a path ending with this, the next write of the bridge record throws (a kill). */
  killAfterWrite?: { suffix: string; armed: boolean } | null;
  /** Watcher notifications are dropped while set (a missed event). */
  muteWatch?: boolean;
  /** Runs before every file-system call with its name and first argument (a race injected at an exact step). */
  before?: ((op: string, file: string, args: unknown[]) => void | Promise<void>) | null;
  /** Runs after every readFile with the file read. */
  afterRead?: ((file: string) => void) | null;
}

export interface FsStats {
  openWatchers: () => number;
  /** The most readFile calls in flight at once, and every file read with its size. */
  maxConcurrentReads: () => number;
  reads: { file: string; size: number }[];
}

/** The file a bridge write targets: a projection is written to ".<name>.aos-bridge-w-<hex>.tmp" and renamed onto <name>. */
export const writeTarget = (file: string): string => {
  const m = /^\.(.+)\.aos-bridge-w-[0-9a-f]{8}\.tmp$/.exec(path.basename(file));
  return m ? path.join(path.dirname(file), m[1]!) : file;
};

/** Node's fs through the bridge's port, with faults injected and watchers counted. */
export function faultyFs(faults: Faults, base: FsPort = nodeFs): FsPort & FsStats {
  let open = 0, inFlight = 0, maxInFlight = 0;
  const reads: { file: string; size: number }[] = [];
  const err = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
  const wrapped: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(base)) {
    if (name === 'watch' || typeof fn !== 'function') continue;
    wrapped[name] = async (...args: unknown[]) => { await faults.before?.(name, String(args[0]), args); return (fn as (...a: unknown[]) => unknown)(...args); };
  }
  const via = wrapped as unknown as FsPort;
  return {
    ...via,
    async readFile(file, maxBytes) {
      await faults.before?.('readFile', file, [file, maxBytes]);
      if (faults.lock && file.endsWith(faults.lock.suffix)) throw err(faults.lock.code);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      let bytes: Uint8Array;
      try { bytes = await base.readFile(file, maxBytes); } finally { inFlight--; }
      reads.push({ file, size: bytes.byteLength });
      faults.afterRead?.(file);
      if (faults.partial && faults.partial.times > 0 && file.endsWith(faults.partial.suffix)) { faults.partial.times--; return bytes.subarray(0, Math.floor(bytes.byteLength / 2)); }
      return bytes;
    },
    async writeDurable(file, data, opts) {
      await faults.before?.('writeDurable', file, [file, data, opts]);
      if (faults.writeError && writeTarget(file).endsWith(faults.writeError.suffix)) throw err(faults.writeError.code);
      if (faults.killAfterWrite?.armed && file.endsWith('bridge.json')) { faults.killAfterWrite = null; throw err('EKILLED'); }
      await base.writeDurable(file, data, opts);
      if (faults.killAfterWrite && writeTarget(file).endsWith(faults.killAfterWrite.suffix)) faults.killAfterWrite.armed = true;
    },
    watch(root, listener) {
      const handle = base.watch(root, (event, filename) => { if (!faults.muteWatch) listener(event, filename); });
      open++;
      let closed = false;
      return { close: () => { if (!closed) { closed = true; open--; } handle.close(); }, on: (event, l) => handle.on(event, l) };
    },
    openWatchers: () => open,
    maxConcurrentReads: () => maxInFlight,
    reads,
  };
}

/**
 * Whether this volume gives folders 8.3 short names, and why not when it does not. Probed without a process: a folder
 * with a long name is made and looked up by the short name Windows would give it.
 */
export function shortNames(dir: string): { on: boolean; why: string } {
  if (process.platform !== 'win32') return { on: false, why: 'short names exist only on Windows' };
  const probe = path.join(dir, 'a-long-folder-name');
  fs.mkdirSync(probe);
  try {
    return fs.existsSync(path.join(dir, 'A-LONG~1')) ? { on: true, why: '' } : { on: false, why: 'this volume has 8.3 short names turned off' };
  } finally { fs.rmdirSync(probe); }
}

/** Whether this process may create a symbolic link to a file (Windows needs Developer Mode or the privilege). */
export function fileSymlinks(dir: string): boolean {
  const target = path.join(dir, 'symlink-probe-target');
  const link = path.join(dir, 'symlink-probe-link');
  fs.writeFileSync(target, 'x');
  try { fs.symlinkSync(target, link, 'file'); fs.unlinkSync(link); return true; } catch { return false; } finally { fs.rmSync(target, { force: true }); }
}

/** The real clock with an offset a test can jump, and a count of the timers still waiting. */
export function jumpingClock(): Clock & { jump(ms: number): void; outstanding(): number } {
  let offset = 0;
  const live = new Set<unknown>();
  return {
    now: () => Date.now() + offset,
    setTimeout: (fn, ms) => { const h: unknown = systemClock.setTimeout(() => { live.delete(h); fn(); }, ms); live.add(h); return h; },
    clearTimeout: (h) => { live.delete(h); systemClock.clearTimeout(h); },
    jump: (ms) => { offset += ms; },
    outstanding: () => live.size,
  };
}

export const FAST: Partial<BridgeTiming> = { debounceMs: 30, settleMs: 15, readRetries: 6, lockRetries: 3, lockBackoffMs: 5, retryMs: 200, rescanMs: 3_600_000, tickMs: 1_000, jumpMs: 60_000 };

export interface Rig {
  dir: string;
  root: string;
  state: string;
  docs: FakeDocs;
  bridges: DiskBridge[];
  file(rel: string): string;
  write(rel: string, content: string | Uint8Array): void;
  read(rel: string): string;
  make(opts: Partial<DiskBridgeOptions> & { mapping: DiskBridgeOptions['mapping'] }): DiskBridge;
  stopAll(): Promise<void>;
}

export function rig(): Rig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  const root = path.join(dir, 'checkout');
  const state = path.join(dir, 'state');
  fs.mkdirSync(root, { recursive: true });
  const docs = new FakeDocs();
  const bridges: DiskBridge[] = [];
  const file = (rel: string) => path.join(root, ...rel.split('/'));
  return {
    dir, root, state, docs, bridges, file,
    write: (rel, content) => { fs.mkdirSync(path.dirname(file(rel)), { recursive: true }); fs.writeFileSync(file(rel), content); },
    read: (rel) => fs.readFileSync(file(rel), 'utf8'),
    make: (opts) => {
      const b = new DiskBridge({ root, stateDir: state, documents: docs, actor: ME, timing: FAST, ...opts });
      bridges.push(b);
      return b;
    },
    stopAll: async () => { for (const b of bridges.splice(0)) await b.stop(); },
  };
}

/** Waits for a condition the watcher and the bridge reach asynchronously. */
export const until = (fn: () => void, timeout = 12_000): Promise<void> => vi.waitFor(fn, { timeout, interval: 20 });

/** Lets notifications arrive and the bridge finish, for asserting that nothing happened. */
export async function quiet(bridge: DiskBridge, ms = 400): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
  await bridge.settled();
}

export const stateOf = (bridge: DiskBridge, p: string) => bridge.snapshot().files.find((f) => f.path === p);
