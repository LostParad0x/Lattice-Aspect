import { NetError } from './errors.js';

/**
 * Frames on a channel stream (Shared projects package 2A, 2026-11-22). A frame is a 4-byte big-endian length and that
 * many bytes of payload; the payload is a kind byte, an id length byte, the id (the caller's own, UTF-8, at most 255
 * bytes) and the body. The id travels exactly as given: deduplication after a reconnect is the caller's job, so this
 * layer never renumbers or hides an id.
 *
 * The reader checks the length prefix against the channel's ceiling as soon as the four bytes are in, before it collects
 * the frame, so a peer cannot make this side hold more than one ceiling's worth of one frame.
 */

export const FRAME_PREFIX_BYTES = 4;
export const MAX_ID_BYTES = 255;

export const FrameKind = { hello: 0, message: 1, request: 2, response: 3, errorResponse: 4 } as const;
export type FrameKind = typeof FrameKind[keyof typeof FrameKind];
const KINDS = new Set<number>(Object.values(FrameKind));

export interface Frame {
  kind: FrameKind;
  /** The caller's id, or '' when the frame has none. */
  id: string;
  body: Uint8Array;
}

/** A frame as read off a stream, with the bytes it took on the wire: what a reader's limits count, never only the body. */
export interface ReadFrame extends Frame {
  wireBytes: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** The payload length a frame would have, for checking a ceiling before anything is built. */
export function payloadLength(id: string, body: Uint8Array): number {
  return 2 + encoder.encode(id).length + body.length;
}

/** The whole frame as it goes on the stream: length prefix, then payload. */
export function encodeFrame(frame: Frame, ceiling: number): Uint8Array {
  const id = encoder.encode(frame.id);
  if (id.length > MAX_ID_BYTES) throw new NetError('invalid-frame', `A frame id may be at most ${MAX_ID_BYTES} bytes; this one is ${id.length}.`);
  const length = 2 + id.length + frame.body.length;
  if (length > ceiling) throw new NetError('frame-too-large', `A ${length}-byte frame is above this channel's ${ceiling}-byte ceiling.`);
  const out = new Uint8Array(FRAME_PREFIX_BYTES + length);
  new DataView(out.buffer).setUint32(0, length);
  out[4] = frame.kind;
  out[5] = id.length;
  out.set(id, 6);
  out.set(frame.body, 6 + id.length);
  return out;
}

/** A payload taken apart. Throws `invalid-frame` for an unknown kind, an id that runs past the end or is not UTF-8. */
export function decodePayload(payload: Uint8Array): Frame {
  if (payload.length < 2) throw new NetError('invalid-frame', 'A frame payload is shorter than its header.');
  const kind = payload[0]!;
  if (!KINDS.has(kind)) throw new NetError('invalid-frame', `Unknown frame kind ${kind}.`);
  const idLength = payload[1]!;
  if (2 + idLength > payload.length) throw new NetError('invalid-frame', 'A frame id runs past the end of its frame.');
  let id: string;
  try { id = decoder.decode(payload.subarray(2, 2 + idLength)); }
  catch (error) { throw new NetError('invalid-frame', 'A frame id is not UTF-8.', { cause: error }); }
  return { kind: kind as FrameKind, id, body: payload.subarray(2 + idLength) };
}

const EMPTY = new Uint8Array(0);
/** The smallest buffer a reader allocates. */
const MIN_BYTES = 4 * 1024;
/** The largest buffer a reader keeps once everything in it has been taken (an idle stream holds no more than this). */
const KEEP_BYTES = 16 * 1024;
/** Growth beyond what is needed is capped, so a reader's buffer is at most this much larger than the bytes it holds. */
export const READER_SLACK_BYTES = 256 * 1024;

/**
 * Collects frames from a stream's chunks. `push` returns the frames that are complete; it throws `frame-too-large` the
 * moment a length prefix is above the ceiling, holding nothing of that frame beyond the chunks already received.
 *
 * Every chunk is copied into one growing buffer as it arrives, never kept as it came. A chunk is often a view onto a
 * much larger buffer (libp2p's noise decrypts in place, so one byte can keep a whole socket read alive), and each kept
 * chunk is an object of about a hundred bytes: a peer sending a frame a byte at a time made the reader hold 109 bytes of
 * memory per byte (measured in review, 2026-11-22). Copied, memory follows the bytes: the buffer is at most
 * READER_SLACK_BYTES larger than what it holds, and frames are copied out of it, so they never pin it.
 */
export class FrameReader {
  private readonly ceiling: number;
  private buf: Uint8Array = EMPTY;
  private start = 0;
  private end = 0;
  /** The payload length of the frame being collected, once its prefix has been read. */
  private expected: number | null = null;

  constructor(ceiling: number) {
    this.ceiling = ceiling;
  }

  /** Bytes held for a frame not yet complete. */
  get pending(): number {
    return this.end - this.start;
  }

  /** The bytes the reader's buffer takes up, held or not: what its memory really is. */
  get capacity(): number {
    return this.buf.length;
  }

  /** Whether part of a frame has arrived and the rest has not. */
  get midFrame(): boolean {
    return this.expected !== null || this.end > this.start;
  }

  /** Whether a whole frame is waiting to be taken (so a frame not yet taken is this side's delay, not the peer's). */
  get hasWholeFrame(): boolean {
    const pending = this.end - this.start;
    if (this.expected !== null) return pending >= this.expected;
    if (pending < FRAME_PREFIX_BYTES) return false;
    return pending >= FRAME_PREFIX_BYTES + this.prefixAt(this.start);
  }

  /** Lets go of everything held (a reader whose stream ended). */
  release(): void {
    this.buf = EMPTY;
    this.start = 0;
    this.end = 0;
    this.expected = null;
  }

  /** Every frame the chunk completes. A caller that must bound how many it holds uses `append` and `next` instead. */
  push(chunk: Uint8Array): ReadFrame[] {
    this.append(chunk);
    const frames: ReadFrame[] = [];
    for (let frame = this.next(); frame; frame = this.next()) frames.push(frame);
    return frames;
  }

  /** Copies bytes in without taking any frame apart, so they stay compact until the caller wants the next frame. */
  append(chunk: Uint8Array): void {
    const size = chunk.length;
    if (size === 0) return;
    if (this.end + size > this.buf.length) this.makeRoom(size);
    this.buf.set(chunk, this.end);
    this.end += size;
  }

  /** The next complete frame, or undefined until more bytes arrive. Throws `frame-too-large` on the prefix. */
  next(): ReadFrame | undefined {
    if (this.expected === null) {
      if (this.end - this.start < FRAME_PREFIX_BYTES) return undefined;
      const length = this.prefixAt(this.start);
      if (length > this.ceiling) {
        this.release();
        throw new NetError('frame-too-large', `A peer announced a ${length}-byte frame, above this channel's ${this.ceiling}-byte ceiling; it was refused before it was read.`);
      }
      this.start += FRAME_PREFIX_BYTES;
      this.expected = length;
    }
    if (this.end - this.start < this.expected) return undefined;
    const length = this.expected;
    // A copy of its own, so a frame waiting for its handler never keeps the reader's buffer alive.
    const payload = this.buf.slice(this.start, this.start + length);
    this.start += length;
    this.expected = null;
    this.settle();
    return { ...decodePayload(payload), wireBytes: FRAME_PREFIX_BYTES + length };
  }

  private prefixAt(at: number): number {
    const b = this.buf;
    return ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
  }

  /** Room for `size` more bytes: slide what is held to the front if that is enough, else grow (by at most READER_SLACK_BYTES spare). */
  private makeRoom(size: number): void {
    const held = this.end - this.start;
    const needed = held + size;
    if (needed <= this.buf.length && held <= this.buf.length >>> 1) {
      this.buf.copyWithin(0, this.start, this.end);
    } else {
      const grown = new Uint8Array(Math.max(needed, MIN_BYTES, Math.min(this.buf.length * 2, needed + READER_SLACK_BYTES)));
      grown.set(this.buf.subarray(this.start, this.end));
      this.buf = grown;
    }
    this.start = 0;
    this.end = held;
  }

  /** After a frame is taken: an emptied buffer is let go if large, and one mostly empty is made smaller. */
  private settle(): void {
    const held = this.end - this.start;
    if (held === 0) {
      if (this.buf.length > KEEP_BYTES) this.buf = EMPTY;
      this.start = 0;
      this.end = 0;
    } else if (this.buf.length > READER_SLACK_BYTES && held * 4 < this.buf.length) {
      const smaller = new Uint8Array(Math.max(held * 2, MIN_BYTES));
      smaller.set(this.buf.subarray(this.start, this.end));
      this.buf = smaller;
      this.start = 0;
      this.end = held;
    }
  }
}
