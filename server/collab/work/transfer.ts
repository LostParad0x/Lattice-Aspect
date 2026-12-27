import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod/v3';
import { HASH_RE, type DeviceId, type PersonId } from '../../../shared/collab/ids.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import { activeMember, holdsScope, scopeCapabilities } from '../core/access.js';
import { seenArtifact } from '../core/commands-artifacts.js';
import { own } from '../core/maps.js';
import type { DocsLane } from '../binding/mux.js';
import { CHUNK_BYTES, LOCAL_CALLER, type BlobStore, type TransferStatus } from '../store/blobs.js';
import { CollabStoreError } from '../store/paths.js';

/**
 * Artifact bytes between engines (package 3C; BRIEF 8.3), on the project's `blobs` channel (2A's bulk channel, carried per
 * project by the multiplexer exactly as `docs` is: only between peers the project let in). Every message is a request and
 * its answer: a four-byte length, a small JSON header, then raw bytes for a chunk.
 *
 * The host serves, and receives. A member asks the host for a version's manifest (its SHA-256, length, chunk size and
 * every chunk's hash) and then its chunks, each one checked again against what the asking device's person may see now:
 * the artifact in a scope they hold, the version one of its versions. Nothing names content by hash alone, so no member
 * can fetch bytes of an artifact they cannot see by knowing a hash. A member sends the host the bytes of versions it made
 * (begin, chunks, finish), received into the host's store under that device's identity (`caller`), with the store's
 * caps, quota, disk-space check, chunk hashes and final verification; only someone who may suggest or edit somewhere may
 * send at all.
 *
 * The receiving side always receives through the content-addressed store's chunked receipt (package 1C): declared length
 * and hash, chunk hashes checked on arrival (a corrupt chunk is refused and fetched again), resumption from the chunks
 * already written after a cut or a restart, cancellation, and the final hash before anything is committed. Only then is
 * the content referenced by the version that names it.
 */

const HEADER_MAX = 64 * 1024;
export const REQUEST_TIMEOUT_MS = 30_000;
/** Chunks in flight per transfer: half the channel's eight frames per peer, so two transfers share it. */
export const CHUNKS_IN_FLIGHT = 4;
/** A corrupt chunk is fetched again this many times before the transfer is given up as corrupt. */
const CHUNK_RETRIES = 3;

export function encode(header: Record<string, unknown>, bytes?: Uint8Array): Uint8Array {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const out = Buffer.alloc(4 + json.length + (bytes?.byteLength ?? 0));
  out.writeUInt32BE(json.length, 0);
  json.copy(out, 4);
  if (bytes) out.set(bytes, 4 + json.length);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function decode(buf: Uint8Array): { header: unknown; bytes: Uint8Array } | null {
  if (buf.byteLength < 4) return null;
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const len = b.readUInt32BE(0);
  if (len > HEADER_MAX || 4 + len > b.length) return null;
  try { return { header: JSON.parse(b.subarray(4, 4 + len).toString('utf8')), bytes: buf.subarray(4 + len) }; } catch { return null; }
}

const recordId = z.string().regex(/^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}:[A-Za-z0-9_-]{8,80}$/);
const hash = z.string().regex(HASH_RE);
const transferId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const index = z.number().int().min(0).max(1_000_000);
const length = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const chunkSize = z.number().int().min(CHUNK_BYTES.min).max(CHUNK_BYTES.max);
const requestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('manifest'), artifactId: recordId, versionId: recordId }).strict(),
  z.object({ op: z.literal('chunk'), artifactId: recordId, versionId: recordId, index }).strict(),
  z.object({ op: z.literal('begin'), transferId, hash, length, chunkSize, chunkHashes: z.array(hash).max(65_536) }).strict(),
  z.object({ op: z.literal('put'), transferId, index }).strict(),
  z.object({ op: z.literal('finish'), transferId, hash, length, chunkSize }).strict(),
  z.object({ op: z.literal('cancel'), transferId }).strict(),
]);
type Request = z.infer<typeof requestSchema>;

/** A transfer refusal, with a code the engine maps to its own. */
export class TransferRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

// ---------------------------------------------------------------- chunk hashes (both sides)

/** Each chunk's SHA-256 of a local file, read as a stream once and remembered (bounded) by content and chunk size. */
export class ChunkHashes {
  private readonly cache = new Map<string, string[]>();
  private readonly kept: number;
  constructor(kept = 32) { this.kept = kept; }

  async of(file: string, contentHash: string, size: number): Promise<string[]> {
    const key = `${contentHash}:${size}`;
    const hit = this.cache.get(key);
    if (hit) { this.cache.delete(key); this.cache.set(key, hit); return hit; }
    const out: string[] = [];
    let h = createHash('sha256'), filled = 0;
    for await (const piece of fs.createReadStream(file, { highWaterMark: 256 * 1024 })) {
      let buf = piece as Buffer;
      while (buf.length) {
        const take = Math.min(size - filled, buf.length);
        h.update(buf.subarray(0, take));
        filled += take;
        buf = buf.subarray(take);
        if (filled === size) { out.push(h.digest('hex')); h = createHash('sha256'); filled = 0; }
      }
    }
    if (filled > 0) out.push(h.digest('hex'));
    this.cache.set(key, out);
    while (this.cache.size > this.kept) this.cache.delete(this.cache.keys().next().value!);
    return out;
  }
}

async function readChunk(file: string, at: number, n: number): Promise<Uint8Array> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const { bytesRead } = await fh.read(buf, got, n - got, at + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    if (got !== n) throw new TransferRefusal('corrupt', 'The file is shorter than its record says.');
    return new Uint8Array(buf.buffer, buf.byteOffset, n);
  } finally { await fh.close(); }
}

const statusHeader = (s: TransferStatus) => ({ ok: true, state: s.state, missing: s.missing, verifiedChunks: s.verifiedChunks, chunkCount: s.chunkCount, error: s.error });
const storeCode = (error: unknown): string => (error instanceof CollabStoreError ? error.code : error instanceof TransferRefusal ? error.code : 'failed');

// ---------------------------------------------------------------- the host: serving and receiving

export interface ServeContext {
  /** The host's state now (who holds what). */
  state(): Readonly<ProjectState>;
  blobs: BlobStore;
  chunkSize: number;
  hashes: ChunkHashes;
  /** A test seam: the bytes of a chunk as they are about to be sent (the corrupt-chunk test changes one). */
  outgoing?(index: number, bytes: Uint8Array): Uint8Array;
}

/** The person a peer device belongs to, while both are in the project. */
function personOf(state: Readonly<ProjectState>, peer: DeviceId): PersonId | null {
  const d = own(state.devices, peer);
  return d && activeMember(state, d.personId) ? d.personId : null;
}

/**
 * Answers one request on the host's `blobs` lane. A version the asking person cannot see is answered exactly as one that
 * does not exist; refusals are codes, never the store's own words about another device.
 */
export async function serveBlobRequest(ctx: ServeContext, peer: DeviceId, body: Uint8Array): Promise<Uint8Array> {
  const msg = decode(body);
  const parsed = msg ? requestSchema.safeParse(msg.header) : null;
  if (!msg || !parsed?.success) return encode({ ok: false, code: 'invalid' });
  const r: Request = parsed.data;
  const state = ctx.state();
  const person = personOf(state, peer);
  if (!person) return encode({ ok: false, code: 'not-found' });
  try {
    if (r.op === 'manifest' || r.op === 'chunk') {
      const a = seenArtifact(state, person, r.artifactId);
      const v = a ? own(a.versions, r.versionId) : undefined;
      if (!a || !v) return encode({ ok: false, code: 'not-found' });
      const status = await ctx.blobs.status(v.h, { caller: peer });
      // the host does not hold it (its author has not sent it yet), or holds it wrong: told apart, never served
      if (status === 'corrupt') return encode({ ok: false, code: 'corrupt' });
      if (status !== 'available') return encode({ ok: false, code: 'missing' });
      const file = await ctx.blobs.availablePath(v.h, { caller: peer });
      if (r.op === 'manifest') {
        const chunkHashes = v.l === 0 ? [] : await ctx.hashes.of(file, v.h, ctx.chunkSize);
        return encode({ ok: true, hash: v.h, length: v.l, chunkSize: ctx.chunkSize, chunkHashes });
      }
      const count = Math.ceil(v.l / ctx.chunkSize);
      if (r.index >= count) return encode({ ok: false, code: 'invalid' });
      const at = r.index * ctx.chunkSize;
      let bytes = await readChunk(file, at, Math.min(ctx.chunkSize, v.l - at));
      if (ctx.outgoing) bytes = ctx.outgoing(r.index, bytes);
      return encode({ ok: true, index: r.index }, bytes);
    }
    // receiving a member's own version: only someone who may suggest or edit in a scope they hold sends bytes at all
    const mayWrite = Object.keys(state.scopes).some((s) => holdsScope(state, person, s) && (scopeCapabilities(state, person, s).has('edit') || scopeCapabilities(state, person, s).has('suggest')));
    if (!mayWrite) return encode({ ok: false, code: 'not-allowed' });
    if (r.op === 'begin') {
      return encode(statusHeader(await ctx.blobs.beginTransfer({ id: r.transferId, hash: r.hash, length: r.length, chunkSize: r.chunkSize, chunkHashes: r.chunkHashes.length ? r.chunkHashes : undefined }, { caller: peer })));
    }
    if (r.op === 'put') return encode(statusHeader(await ctx.blobs.receiveChunk(r.transferId, r.index, msg.bytes, { caller: peer })));
    if (r.op === 'finish') return encode(statusHeader(await ctx.blobs.finishTransfer(r.transferId, { caller: peer, manifest: { hash: r.hash, length: r.length, chunkSize: r.chunkSize } })));
    return encode(statusHeader(ctx.blobs.cancelTransfer(r.transferId, { caller: peer })));
  } catch (error) {
    return encode({ ok: false, code: storeCode(error) });
  }
}

// ---------------------------------------------------------------- a member: fetching and sending

export interface ClientContext {
  lane: DocsLane;
  host: DeviceId;
  blobs: BlobStore;
  hashes: ChunkHashes;
  chunkSize: number;
  signal: AbortSignal;
  progress(done: number, total: number): void;
  /** A test seam: called before each chunk request; a throw cuts the transfer as a lost connection would. */
  beforeChunk?(index: number): void;
}

let requestSeq = 0;
async function ask(ctx: Pick<ClientContext, 'lane' | 'host'>, header: Record<string, unknown>, bytes?: Uint8Array): Promise<{ header: Record<string, any>; bytes: Uint8Array }> {
  requestSeq = (requestSeq + 1) % 1_000_000_000;
  const reply = await ctx.lane.request(ctx.host, `b${requestSeq}`, encode(header, bytes), REQUEST_TIMEOUT_MS);
  const m = decode(reply);
  if (!m || !m.header || typeof m.header !== 'object') throw new TransferRefusal('failed', 'The host answered in an unexpected form.');
  return { header: m.header as Record<string, any>, bytes: m.bytes };
}

const stopped = (signal: AbortSignal) => { if (signal.aborted) throw new TransferRefusal('cancelled', 'The transfer was stopped.'); };
const fail = (code: string): never => {
  if (code === 'missing') throw new TransferRefusal('missing', 'The host does not hold this version\'s bytes yet: its author\'s device has not sent them.');
  if (code === 'corrupt') throw new TransferRefusal('corrupt', 'The host\'s copy of these bytes is damaged.');
  if (code === 'not-found') throw new TransferRefusal('not-found', 'There is no such version you can see.');
  throw new TransferRefusal(code, `The host refused the transfer (${code}).`);
};

/**
 * Fetches a version's bytes from the host into this device's store and references them by `ref`. Resumes a transfer a
 * cut or a restart left (the same id and manifest, only the missing chunks); a corrupt chunk is refused by the store and
 * fetched again; the whole file is hashed before it is committed. The manifest must name the content the log names.
 */
export async function fetchVersion(ctx: ClientContext, want: { artifactId: string; versionId: string; hash: string; length: number }, ref: string): Promise<void> {
  if ((await ctx.blobs.status(want.hash, { local: LOCAL_CALLER })) === 'available') { ctx.blobs.addRef(want.hash, ref); ctx.progress(want.length, want.length); return; }
  stopped(ctx.signal);
  const m = await ask(ctx, { op: 'manifest', artifactId: want.artifactId, versionId: want.versionId });
  if (m.header.ok !== true) fail(String(m.header.code));
  if (m.header.hash !== want.hash || m.header.length !== want.length) throw new TransferRefusal('corrupt', 'The host\'s manifest names other content than the record does.');
  const id = `d-${want.hash.slice(0, 48)}`;
  const manifest = { id, hash: want.hash, length: want.length, chunkSize: Number(m.header.chunkSize), chunkHashes: want.length === 0 ? undefined : (m.header.chunkHashes as string[]) };
  let status = await ctx.blobs.beginTransfer(manifest, { local: LOCAL_CALLER, ref });
  const tries = new Map<number, number>();
  while (status.state === 'receiving') {
    ctx.progress(status.verifiedChunks * manifest.chunkSize, want.length);
    if (status.missing.length === 0) { status = await ctx.blobs.finishTransfer(id, { local: LOCAL_CALLER, ref }); break; }
    const batch = status.missing.slice(0, CHUNKS_IN_FLIGHT);
    await Promise.all(batch.map(async (i) => {
      stopped(ctx.signal);
      ctx.beforeChunk?.(i);
      const c = await ask(ctx, { op: 'chunk', artifactId: want.artifactId, versionId: want.versionId, index: i });
      if (c.header.ok !== true) fail(String(c.header.code));
      try { await ctx.blobs.receiveChunk(id, i, c.bytes, { local: LOCAL_CALLER }); } catch (error) {
        if (!(error instanceof CollabStoreError) || (error.code !== 'chunk-corrupt' && error.code !== 'chunk-length')) throw error;
        const n = (tries.get(i) ?? 0) + 1;
        tries.set(i, n);
        // a chunk that does not match its hash is refused and fetched again; a host that keeps sending a bad one is given up on
        if (n > CHUNK_RETRIES) throw new TransferRefusal('corrupt', `Chunk ${i} kept arriving damaged.`);
      }
    }));
    status = await ctx.blobs.transferStatus(id, { local: LOCAL_CALLER, manifest });
  }
  if (status.state !== 'committed') throw new TransferRefusal(status.error === 'hash-mismatch' ? 'corrupt' : status.state === 'expired' ? 'expired' : 'failed', status.detail ?? 'The transfer did not finish.');
  ctx.progress(want.length, want.length);
}

/** Stops a fetch this device started and removes what arrived (an explicit cancel; a cut keeps it for resuming). */
export function cancelFetch(blobs: BlobStore, contentHash: string): boolean {
  try { return blobs.cancelTransfer(`d-${contentHash.slice(0, 48)}`, { local: LOCAL_CALLER }).state === 'cancelled'; } catch { return false; }
}

/**
 * Sends the host the bytes of a version this device made, from its own store: begin (resuming what the host already
 * has), the missing chunks with their hashes, then finish, which the host verifies before it commits. True once the host
 * holds the content.
 */
export async function sendVersion(ctx: ClientContext, content: { hash: string; length: number }): Promise<void> {
  const file = await ctx.blobs.availablePath(content.hash, { local: LOCAL_CALLER });
  const size = ctx.chunkSize;
  const chunkHashes = content.length === 0 ? [] : await ctx.hashes.of(file, content.hash, size);
  const id = `u-${content.hash.slice(0, 48)}`;
  const begin = { op: 'begin', transferId: id, hash: content.hash, length: content.length, chunkSize: size, chunkHashes };
  let s = (await ask(ctx, begin)).header;
  for (let restarts = 0; s.ok === true && (s.state === 'expired' || s.state === 'failed' || s.state === 'cancelled') && restarts < 2; restarts++) s = (await ask(ctx, begin)).header;
  while (s.ok === true && s.state === 'receiving') {
    stopped(ctx.signal);
    ctx.progress(Number(s.verifiedChunks) * size, content.length);
    const missing = (s.missing as number[]) ?? [];
    if (missing.length === 0) { s = (await ask(ctx, { op: 'finish', transferId: id, hash: content.hash, length: content.length, chunkSize: size })).header; break; }
    for (let k = 0; k < missing.length; k += CHUNKS_IN_FLIGHT) {
      const answers = await Promise.all(missing.slice(k, k + CHUNKS_IN_FLIGHT).map(async (i) => {
        stopped(ctx.signal);
        ctx.beforeChunk?.(i);
        const at = i * size;
        return (await ask(ctx, { op: 'put', transferId: id, index: i }, await readChunk(file, at, Math.min(size, content.length - at)))).header;
      }));
      const bad = answers.find((a) => a.ok !== true);
      if (bad) fail(String(bad.code));
    }
    // ask again where it stands (the host's missing list names at most 256 at a time)
    s = (await ask(ctx, begin)).header;
  }
  if (s.ok !== true) fail(String(s.code));
  if (s.state !== 'committed') throw new TransferRefusal('failed', `The host did not take the file (${String(s.error ?? s.state)}).`);
  ctx.progress(content.length, content.length);
}
