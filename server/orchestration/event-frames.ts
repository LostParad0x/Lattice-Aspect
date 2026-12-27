import { createHash } from 'node:crypto';
import type { ManagedEvent, ManagedState } from '../../shared/unified.js';

/** One wire contract for all writers and readers. Bytes include outer escaping, checksum, framing and newline. */
export const EVENT_FRAME_BYTES = 3_000_000;
export const EVENT_FRAME_COUNT = 100;
export const EVENT_RETAIN_BYTES = 48_000_000;
export const EVENT_RETAIN_COUNT = 3000;
export const EVENT_COMPACT_BYTES = 80_000_000;
export const EVENT_JOURNAL_BYTES = 102_000_000;
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export interface EventBatch { events: ManagedEvent[]; nextSeq: number; cursors?: ManagedState['cursors']; baseSeq?: number }
export class EventFrameSizeError extends Error {
  readonly code = 'TOO_LARGE';
  constructor() { super('One event or cursor record exceeds the serialized journal byte limit. It was not written; preserve the source output for explicit copy recovery.'); }
}
export function encodeEventFrame(batch: EventBatch): string {
  const payload = JSON.stringify(batch);
  return JSON.stringify({ version: 1, digest: digest(payload), payload }) + '\n';
}
/** Account for the JSON-in-JSON escaping in the actual journal, not source character count. */
export function encodedEventBytes(event: ManagedEvent): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(event))) - 2;
}
export function* frameEvents(events: readonly ManagedEvent[], nextSeq: number, cursors?: ManagedState['cursors'], baseSeq?: number, maxCount = EVENT_FRAME_COUNT): Generator<string> {
  if (!Number.isSafeInteger(nextSeq) || nextSeq < 1 || !Number.isSafeInteger(maxCount) || maxCount < 1 || maxCount > EVENT_FRAME_COUNT) throw new Error('Invalid event frame cursor/count');
  const initial = events[0]?.seq ?? nextSeq;
  if (events.some((event, i) => event.seq !== initial + i) || nextSeq !== initial + events.length) throw new Error('Managed append sequence is not contiguous');
  let batch: ManagedEvent[] = [], size = 0, first = true;
  // A separately framed cursor checkpoint keeps its bounded overhead out of every event and covers empty windows.
  const finish = (values: ManagedEvent[]) => {
    const result = encodeEventFrame({ events: values, nextSeq: values.at(-1)!.seq + 1, ...(first && baseSeq !== undefined ? { baseSeq } : {}) });
    if (Buffer.byteLength(result) > EVENT_FRAME_BYTES) throw new EventFrameSizeError();
    first = false; return result;
  };
  for (const event of events) {
    const bytes = encodedEventBytes(event);
    // The fixed envelope is under 256 bytes for safe integer cursors. Verify the actual encoded frame as well.
    if (bytes + 256 > EVENT_FRAME_BYTES) {
      const single = encodeEventFrame({ events: [event], nextSeq: event.seq + 1, ...(first && baseSeq !== undefined ? { baseSeq } : {}) });
      if (Buffer.byteLength(single) > EVENT_FRAME_BYTES) throw new EventFrameSizeError();
    }
    if (batch.length && (batch.length >= maxCount || size + bytes + 256 > EVENT_FRAME_BYTES)) { yield finish(batch); batch = []; size = 0; }
    batch.push(event); size += bytes + 1;
  }
  if (batch.length) yield finish(batch);
  if (cursors || !events.length) {
    const frame = encodeEventFrame({ events: [], nextSeq, ...(cursors ? { cursors } : {}), ...(first && baseSeq !== undefined ? { baseSeq } : {}) });
    if (Buffer.byteLength(frame) > EVENT_FRAME_BYTES) throw new EventFrameSizeError();
    yield frame;
  }
}
export function decodeEventFrame(line: Buffer, maxBytes = EVENT_FRAME_BYTES): EventBatch {
  if (line.length + 1 > maxBytes) throw new Error('Event journal frame exceeds its byte limit. Use the offline copy-recovery tool; never increase the live parser limit.');
  const row = JSON.parse(line.toString('utf8'));
  if (row.version !== 1) throw new Error('Managed event journal has a newer or unsupported schema.');
  if (typeof row.payload !== 'string' || digest(row.payload) !== row.digest) throw new Error('Managed event journal checksum mismatch.');
  const batch = JSON.parse(row.payload) as EventBatch;
  if (!Array.isArray(batch.events) || batch.events.length > EVENT_FRAME_COUNT || !Number.isSafeInteger(batch.nextSeq) || batch.nextSeq < 1) throw new Error('Invalid managed event journal sequence.');
  return batch;
}
