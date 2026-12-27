import fs from 'node:fs';
import { SHA256_RE } from '../store/paths.js';
import { LOCAL_CALLER, type BlobStore } from '../store/blobs.js';
import type { DocsLane } from '../binding/mux.js';

/**
 * A proposal's content between installations (Shared projects package 4D), over each project's `blobs` channel (2A's
 * bulk channel, carried per project by the multiplexer exactly as the documents' channel is: only between peers the
 * project let in). Content is named only by its SHA-256 and moved in chunks into the receiver's content-addressed store
 * through the store's own chunked transfer (beginTransfer, receiveChunk, finishTransfer), which checks every byte against
 * the hash before anything references it; an interrupted fetch resumes with the chunks still missing.
 *
 * Who is served what is the caller's rule (`allowed`): the host serves a member who may read the project, and only content
 * a proposal in the log names; a member serves only its host, and only its own proposals' content. Anything else, a hash
 * that is not here included, gets the same answer (`unavailable`), so a refusal never says whether content exists.
 *
 * Request: canonical JSON `{ v: 1, k: 'get', hash, index }`. Answer: a 4-byte big-endian header length, the JSON header
 * (`{ ok: true, length, chunk, index }` or `{ ok: false, code }`), then that chunk's bytes.
 */

export const TRANSFER = { chunkBytes: 512 * 1024, inFlight: 4, requestMs: 30_000, requestBytes: 1024 } as const;

export class TransferError extends Error {
  readonly code: 'unavailable' | 'no-peer' | 'invalid' | 'mismatch' | 'failed';
  constructor(code: TransferError['code'], message: string) { super(message); this.name = 'TransferError'; this.code = code; }
}

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

function answer(header: object, bytes: Uint8Array = new Uint8Array(0)): Uint8Array {
  const h = enc.encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.length + bytes.length);
  new DataView(out.buffer).setUint32(0, h.length);
  out.set(h, 4);
  out.set(bytes, 4 + h.length);
  return out;
}

function readAnswer(body: Uint8Array): { header: Record<string, unknown>; bytes: Uint8Array } {
  if (body.byteLength < 4) throw new TransferError('invalid', 'The peer answered with something that is not a content frame.');
  const n = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0);
  if (n > 4096 || 4 + n > body.byteLength) throw new TransferError('invalid', 'The peer answered with something that is not a content frame.');
  const header = JSON.parse(dec.decode(body.subarray(4, 4 + n))) as Record<string, unknown>;
  if (!header || typeof header !== 'object') throw new TransferError('invalid', 'The peer answered with something that is not a content frame.');
  return { header, bytes: body.subarray(4 + n) };
}

/**
 * Answers one content request. `allowed` decides whether this peer may have this hash; the bytes come from the store's
 * own path for content that is committed and right (counted against the peer's hashing budget as the store does).
 */
export async function serveContent(store: BlobStore, peer: string, body: Uint8Array, allowed: (peer: string, hash: string) => boolean): Promise<Uint8Array> {
  let req: { v?: unknown; k?: unknown; hash?: unknown; index?: unknown };
  try {
    if (body.byteLength > TRANSFER.requestBytes) return answer({ ok: false, code: 'invalid' });
    req = JSON.parse(dec.decode(body)) as typeof req;
  } catch { return answer({ ok: false, code: 'invalid' }); }
  if (req?.v !== 1 || req.k !== 'get' || typeof req.hash !== 'string' || !SHA256_RE.test(req.hash) || !Number.isSafeInteger(req.index) || (req.index as number) < 0) return answer({ ok: false, code: 'invalid' });
  const hash = req.hash, index = req.index as number;
  if (!allowed(peer, hash)) return answer({ ok: false, code: 'unavailable' });
  let file: string;
  try { file = await store.availablePath(hash, { caller: peer }); } catch { return answer({ ok: false, code: 'unavailable' }); }
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const length = fs.fstatSync(fd).size;
    const offset = index * TRANSFER.chunkBytes;
    if (offset >= length) return answer({ ok: false, code: 'invalid' });
    const n = Math.min(TRANSFER.chunkBytes, length - offset);
    const buf = Buffer.alloc(n);
    let read = 0;
    while (read < n) { const r = fs.readSync(fd, buf, read, n - read, offset + read); if (r <= 0) break; read += r; }
    if (read !== n) return answer({ ok: false, code: 'unavailable' });
    return answer({ ok: true, length, chunk: TRANSFER.chunkBytes, index }, buf);
  } catch { return answer({ ok: false, code: 'unavailable' }); }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } } }
}

let requests = 0;

/**
 * Fetches content by hash from one peer into this device's store, referenced by `ref`; resolves once it is committed and
 * verified. Content already here and right is only referenced.
 */
export async function fetchContent(store: BlobStore, lane: DocsLane, peer: string, content: { hash: string; length: number }, ref: string, signal?: AbortSignal): Promise<void> {
  if ((await store.status(content.hash, { local: LOCAL_CALLER })) === 'available') { store.addRef(content.hash, ref); return; }
  if (!lane.peers().includes(peer as never)) throw new TransferError('no-peer', 'The device that has this content is not connected now.');
  const id = `src-${content.hash.slice(0, 48)}`;
  const begun = await store.beginTransfer({ id, hash: content.hash, length: content.length, chunkSize: TRANSFER.chunkBytes }, { local: LOCAL_CALLER, ref });
  if (begun.state === 'committed') return;
  const count = Math.ceil(content.length / TRANSFER.chunkBytes);
  const missing = begun.missing.length && count <= 256 ? begun.missing : Array.from({ length: count }, (_, i) => i);
  let next = 0, failure: unknown = null;
  const worker = async () => {
    while (next < missing.length && !failure) {
      if (signal?.aborted) { failure = new TransferError('failed', 'The fetch was stopped.'); return; }
      const index = missing[next++]!;
      try {
        const reply = await lane.request(peer as never, `s${++requests}`, enc.encode(JSON.stringify({ v: 1, k: 'get', hash: content.hash, index })), TRANSFER.requestMs);
        const { header, bytes } = readAnswer(reply);
        if (header.ok !== true) throw new TransferError(header.code === 'unavailable' ? 'unavailable' : 'invalid', 'The peer does not offer this content.');
        if (header.index !== index || header.length !== content.length) throw new TransferError('mismatch', 'The peer answered for other content.');
        await store.receiveChunk(id, index, bytes, { local: LOCAL_CALLER });
      } catch (error) { failure = error; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TRANSFER.inFlight, missing.length) }, () => worker()));
  if (failure) {
    if (failure instanceof TransferError) throw failure;
    throw new TransferError('failed', 'The content could not be fetched.');
  }
  const done = await store.finishTransfer(id, { local: LOCAL_CALLER, ref });
  if (done.state !== 'committed') throw new TransferError('mismatch', 'The content fetched does not match its hash.');
}
