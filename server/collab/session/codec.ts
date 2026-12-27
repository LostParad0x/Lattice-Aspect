import type { ZodType } from 'zod/v3';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import { canonicalBytes, parseBoundedJson } from '../core/bytes.js';

/**
 * Wire encoding for the session layer: canonical JSON bytes out, and in, a bounded parse (size and nesting measured
 * before parsing) followed by the message's strict schema. Everything a peer sends is hostile until it passes both.
 */

/** Nesting allowed in a session message: an item wraps an event, whose payload has the core's own depth bound. */
export const MESSAGE_DEPTH = COLLAB_LIMITS.depth + 8;

export const encodeMessage = (value: unknown): Uint8Array => canonicalBytes(value);

export type Decoded<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Decodes a message within a byte bound and a schema. Never throws. */
export function decodeMessage<T>(bytes: Uint8Array, schema: ZodType<T, any, any>, maxBytes: number): Decoded<T> {
  try {
    const parsed = parseBoundedJson(bytes, maxBytes, MESSAGE_DEPTH);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    const shaped = schema.safeParse(parsed.value);
    if (!shaped.success) return { ok: false, reason: `${shaped.error.issues[0]?.path.join('.') || 'message'} ${shaped.error.issues[0]?.message ?? 'is not valid'}` };
    return { ok: true, value: shaped.data };
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
}
