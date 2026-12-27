import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { ProjectState } from '../../../shared/collab/records.js';
import { HOSTING_LIMITS, type BlobWant, type DocCoverage } from '../../../shared/collab/hosting.js';
import { artifactsExt } from '../core/commands-artifacts.js';
import { documentsOf } from '../core/commands-documents.js';
import { sourceExt } from '../core/commands-source.js';
import { fromB64url, toB64url } from '../core/bytes.js';
import { LOCAL_CALLER, type BlobStore, type TransferStatus } from '../store/blobs.js';
import type { DocEntryLog } from '../store/doc-entries.js';
import { entryHash } from '../store/doc-entries.js';

/**
 * Package 7C: what a move carries besides the log. The project log holds every decision; the content those decisions name
 * lives beside it on the host: each document's accepted update log and snapshot (package 4C, per document, at the host's
 * document sequences), its record, and the bytes of artifact versions and proposals' patches (packages 3C and 4D, in the
 * content-addressed blob store). A move copies all of it the host holds, verifies it on the destination, and makes the
 * destination's document records live only when it opens as the host (so a replica's own documents service never sees
 * them half made).
 */

/** One page of one document, as it crosses the lane. */
export interface DocPage {
  docId: string;
  epoch: number;
  lastSeq: number;
  record?: unknown;
  snapshot: { seq: number; total: number; offset: number; data: string } | null;
  entries: Array<{ seq: number; author: string; data: string }>;
}

export interface ProjectContent {
  /** The documents the log names, each with what this device holds of its current epoch (null: nothing). */
  documents(state: Readonly<ProjectState>): Array<{ docId: string; path: string; coverage: DocCoverage | null; checkpointSeq: number | null }>;
  coverage(docId: string, epoch?: number): DocCoverage | null;
  /** The pages that bring a destination holding `have` to what this device holds. */
  pagesFor(docId: string, have: DocCoverage | null): DocPage[];
  takePage(page: DocPage): { ok: true } | { ok: false; detail: string };
  /** Applies the document records staged by a move (when this device opens as the host). */
  applyStaged(): void;
  /** Contents the project names that this device holds, and those it names that this device does not. */
  contents(state: Readonly<ProjectState>): Promise<{ held: BlobWant[]; notHeld: Array<{ hash: string; ref: string }> }>;
  lacking(wants: readonly BlobWant[]): Promise<string[]>;
  freeBytes(): number;
  chunkHashes(want: BlobWant, chunkSize: number): Promise<string[]>;
  readChunk(want: BlobWant, chunkSize: number, index: number): Promise<Uint8Array>;
  receive(op: { op: 'begin' | 'chunk' | 'finish'; hash: string; length: number; chunkSize: number; chunkHashes?: string[]; index?: number; data?: Uint8Array; ref: string }): Promise<TransferStatus>;
  hasAll(hashes: readonly string[]): Promise<boolean>;
}

const REC = (docId: string) => `documents.rec.${docId.slice(4)}`;
const INDEX = 'documents.index';
const STAGED = 'hosting.staged-records';

interface KeyValue { get(key: string): string | null; set(key: string, value: string): void; delete(key: string): void }
export interface ContentStore { docEntries: DocEntryLog; keyValue: KeyValue; blobs: BlobStore }

const transferId = (hash: string) => `h-${hash.slice(0, 48)}`;

export class StoreContent implements ProjectContent {
  private readonly s: ContentStore;
  /** Snapshot slices arriving in parts, per document and epoch. */
  private readonly partial = new Map<string, { seq: number; total: number; parts: Uint8Array[]; got: number }>();
  constructor(store: ContentStore) { this.s = store; }

  private record(docId: string): { epoch?: number } | null {
    try { return JSON.parse(this.s.keyValue.get(REC(docId)) ?? 'null') as { epoch?: number } | null; } catch { return null; }
  }

  documents(state: Readonly<ProjectState>) {
    const docs = Object.values(documentsOf(state)?.docs ?? {}).slice(0, HOSTING_LIMITS.documents);
    return docs.map((d) => ({ docId: d.docId, path: d.path, coverage: this.coverage(d.docId), checkpointSeq: d.checkpoint ? d.checkpoint.seq : null }));
  }

  /** Accepted rows of an epoch, each sequence once (a replica may have taken an entry twice), after `after`. */
  private rows(docId: string, epoch: number, after: number) {
    const out: Array<{ seq: number; hash: string; author: string; bytes: Uint8Array }> = [];
    const seen = new Set<string>();
    for (let at = after; ;) {
      const page = this.s.docEntries.read(docId, epoch, at);
      if (!page.length) break;
      for (const r of page) {
        const key = `${r.seq}:${r.hash}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ seq: r.seq!, hash: r.hash, author: r.author, bytes: r.bytes });
      }
      at = page[page.length - 1]!.seq!;
      if (page.length < this.s.docEntries.limits.readLimit) break;
    }
    return out;
  }

  coverage(docId: string, epochOf?: number): DocCoverage | null {
    const epoch = epochOf ?? this.record(docId)?.epoch;
    if (typeof epoch !== 'number') return null;
    let snap: { seq: number; bytes: Uint8Array } | null = null;
    try { snap = this.s.docEntries.snapshot(docId, epoch); } catch { snap = null; }
    const rows = this.rows(docId, epoch, snap?.seq ?? 0);
    if (!snap && rows.length === 0) return null;
    const h = createHash('sha256');
    h.update(`snapshot:${snap ? `${snap.seq}:${entryHash(snap.bytes)}` : 'none'}\n`);
    for (const r of rows) h.update(`${r.seq}:${r.hash}\n`);
    return { docId, epoch, snapshotSeq: snap?.seq ?? 0, lastSeq: Math.max(snap?.seq ?? 0, rows.at(-1)?.seq ?? 0, this.s.docEntries.lastSeq(docId)), entries: rows.length, digest: h.digest('hex') };
  }

  pagesFor(docId: string, have: DocCoverage | null): DocPage[] {
    const mine = this.coverage(docId);
    if (!mine) return [];
    if (have && have.epoch === mine.epoch && have.digest === mine.digest && have.lastSeq === mine.lastSeq) return [];
    const record = (() => { try { return JSON.parse(this.s.keyValue.get(REC(docId)) ?? 'null') as unknown; } catch { return null; } })();
    const epoch = mine.epoch, pages: DocPage[] = [];
    const snap = this.s.docEntries.snapshot(docId, epoch);
    // the snapshot again only when the destination's differs; its entries after the destination's last sequence
    const sameSnapshot = !!have && have.epoch === epoch && have.snapshotSeq === mine.snapshotSeq;
    if (snap && !sameSnapshot) {
      for (let offset = 0; offset < snap.bytes.byteLength || offset === 0; offset += HOSTING_LIMITS.docPageBytes) {
        const slice = snap.bytes.subarray(offset, offset + HOSTING_LIMITS.docPageBytes);
        pages.push({ docId, epoch, lastSeq: mine.lastSeq, snapshot: { seq: snap.seq, total: snap.bytes.byteLength, offset, data: toB64url(slice) }, entries: [] });
        if (snap.bytes.byteLength === 0) break;
      }
    }
    // every entry after the snapshot goes (the destination skips those it holds at the same place)
    const from = snap?.seq ?? 0;
    let page: DocPage = { docId, epoch, lastSeq: mine.lastSeq, snapshot: null, entries: [] }, size = 0;
    for (const r of this.rows(docId, epoch, from)) {
      if (page.entries.length >= HOSTING_LIMITS.pageEvents || (size > 0 && size + r.bytes.byteLength > HOSTING_LIMITS.docPageBytes)) { pages.push(page); page = { docId, epoch, lastSeq: mine.lastSeq, snapshot: null, entries: [] }; size = 0; }
      page.entries.push({ seq: r.seq, author: r.author, data: toB64url(r.bytes) });
      size += r.bytes.byteLength;
    }
    pages.push(page);
    // the record goes with the last page, staged until the destination hosts
    pages[pages.length - 1]!.record = record;
    return pages;
  }

  takePage(p: DocPage): { ok: true } | { ok: false; detail: string } {
    const log = this.s.docEntries;
    try {
      if (p.snapshot) {
        const key = `${p.docId}:${p.epoch}`;
        const bytes = fromB64url(p.snapshot.data);
        if (!bytes) return { ok: false, detail: 'A snapshot slice is not readable.' };
        let part = this.partial.get(key);
        if (!part || part.seq !== p.snapshot.seq || p.snapshot.offset === 0) part = { seq: p.snapshot.seq, total: p.snapshot.total, parts: [], got: 0 };
        if (p.snapshot.offset !== part.got) return { ok: false, detail: 'A snapshot slice arrived out of order.' };
        part.parts.push(bytes);
        part.got += bytes.byteLength;
        this.partial.set(key, part);
        if (part.got >= part.total) {
          this.partial.delete(key);
          const whole = Buffer.concat(part.parts.map((x) => Buffer.from(x)));
          const cur = log.snapshot(p.docId, p.epoch);
          if (!cur || cur.seq < part.seq || entryHash(cur.bytes) !== entryHash(whole)) log.compact(p.docId, p.epoch, part.seq, new Uint8Array(whole));
        }
      }
      for (const e of p.entries) {
        const bytes = fromB64url(e.data);
        if (!bytes) return { ok: false, detail: 'An entry is not readable.' };
        const hash = entryHash(bytes);
        const held = log.find(p.docId, p.epoch, hash);
        if (held.some((r) => r.seq === e.seq)) continue;
        if (held.some((r) => r.seq !== null && r.seq !== e.seq)) return { ok: false, detail: `Document ${p.docId} holds that change at another place.` };
        log.append({ docId: p.docId, epoch: p.epoch, author: e.author, bytes, seq: e.seq });
      }
      if (p.lastSeq > log.lastSeq(p.docId)) log.reserveSeq(p.docId, p.lastSeq);
      if (p.record !== undefined && p.record !== null) {
        const staged = this.staged();
        staged[p.docId] = p.record;
        this.s.keyValue.set(STAGED, JSON.stringify(staged));
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: `This device could not store the document (${(error as Error).message}).`.slice(0, 300) };
    }
  }

  private staged(): Record<string, unknown> {
    try { const v = JSON.parse(this.s.keyValue.get(STAGED) ?? '{}') as unknown; return v && typeof v === 'object' ? v as Record<string, unknown> : {}; } catch { return {}; }
  }

  applyStaged(): void {
    const staged = this.staged();
    const ids = Object.keys(staged);
    if (!ids.length) return;
    let index: string[] = [];
    try { const v = JSON.parse(this.s.keyValue.get(INDEX) ?? '[]') as unknown; index = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { index = []; }
    for (const id of ids) {
      this.s.keyValue.set(REC(id), JSON.stringify(staged[id]));
      if (!index.includes(id)) index.push(id);
    }
    this.s.keyValue.set(INDEX, JSON.stringify(index));
    this.s.keyValue.delete(STAGED);
  }

  async contents(state: Readonly<ProjectState>) {
    const wants: Array<{ hash: string; length: number | null; ref: string }> = [];
    for (const [aid, a] of Object.entries(artifactsExt(state).artifacts)) {
      for (const [vid, v] of Object.entries(a.versions)) wants.push({ hash: v.h, length: v.l, ref: `artifact:${aid}:${vid}` });
    }
    for (const p of Object.values(sourceExt(state).proposals)) if (p.patch) wants.push({ hash: p.patch, length: null, ref: `source:${p.patch}` });
    const held: BlobWant[] = [], notHeld: Array<{ hash: string; ref: string }> = [];
    for (const w of wants.slice(0, HOSTING_LIMITS.contentItems)) {
      let status = 'unknown';
      try { status = await this.s.blobs.status(w.hash, { local: LOCAL_CALLER }); } catch { status = 'unknown'; }
      if (status !== 'available') { notHeld.push({ hash: w.hash, ref: w.ref }); continue; }
      let length = w.length;
      if (length === null) { try { length = (await fs.promises.stat(await this.s.blobs.availablePath(w.hash, { local: LOCAL_CALLER }))).size; } catch { notHeld.push({ hash: w.hash, ref: w.ref }); continue; } }
      held.push({ hash: w.hash, length, ref: w.ref });
    }
    return { held, notHeld };
  }

  async lacking(wants: readonly BlobWant[]): Promise<string[]> {
    const out: string[] = [];
    for (const w of wants) {
      let status = 'unknown';
      try { status = await this.s.blobs.status(w.hash, { local: LOCAL_CALLER }); } catch { status = 'unknown'; }
      if (status === 'available') { try { this.s.blobs.addRef(w.hash, w.ref); } catch { /* referenced on the next pass */ } }
      else out.push(w.hash);
    }
    return out;
  }

  freeBytes(): number { try { return Math.max(0, Math.floor(this.s.blobs.freeBytes())); } catch { return 0; } }

  async chunkHashes(want: BlobWant, chunkSize: number): Promise<string[]> {
    if (want.length === 0) return [];
    const file = await this.s.blobs.availablePath(want.hash, { local: LOCAL_CALLER });
    const out: string[] = [];
    let h = createHash('sha256'), filled = 0;
    for await (const piece of fs.createReadStream(file, { highWaterMark: 256 * 1024 })) {
      let buf = piece as Buffer;
      while (buf.length) {
        const take = Math.min(chunkSize - filled, buf.length);
        h.update(buf.subarray(0, take));
        filled += take;
        buf = buf.subarray(take);
        if (filled === chunkSize) { out.push(h.digest('hex')); h = createHash('sha256'); filled = 0; }
      }
    }
    if (filled > 0) out.push(h.digest('hex'));
    return out;
  }

  async readChunk(want: BlobWant, chunkSize: number, index: number): Promise<Uint8Array> {
    const file = await this.s.blobs.availablePath(want.hash, { local: LOCAL_CALLER });
    const at = index * chunkSize, n = Math.max(0, Math.min(chunkSize, want.length - at));
    const fh = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.alloc(n);
      let got = 0;
      while (got < n) { const { bytesRead } = await fh.read(buf, got, n - got, at + got); if (!bytesRead) break; got += bytesRead; }
      return new Uint8Array(buf.buffer, buf.byteOffset, got);
    } finally { await fh.close(); }
  }

  async receive(o: { op: 'begin' | 'chunk' | 'finish'; hash: string; length: number; chunkSize: number; chunkHashes?: string[]; index?: number; data?: Uint8Array; ref: string }): Promise<TransferStatus> {
    const id = transferId(o.hash), call = { local: LOCAL_CALLER } as const;
    const manifest = { id, hash: o.hash, length: o.length, chunkSize: o.chunkSize, ...(o.chunkHashes && o.chunkHashes.length ? { chunkHashes: o.chunkHashes } : {}) };
    if (o.op === 'begin') return this.s.blobs.beginTransfer(manifest, { ...call, ref: o.ref });
    if (o.op === 'chunk') return this.s.blobs.receiveChunk(id, o.index ?? 0, o.data ?? new Uint8Array(0), call);
    return this.s.blobs.finishTransfer(id, { ...call, ref: o.ref });
  }

  async hasAll(hashes: readonly string[]): Promise<boolean> {
    for (const h of hashes) {
      try { if ((await this.s.blobs.status(h, { local: LOCAL_CALLER })) !== 'available') return false; } catch { return false; }
    }
    return true;
  }
}
