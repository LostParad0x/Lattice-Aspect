import { canonicalJson, sha256Hex } from '../core/bytes.js';
import type { ProjectStore } from '../store/project-store.js';

/**
 * What a keyed submit asked for, kept beside its command (Shared projects package 2D, third fix pass, item 5).
 *
 * A keyed submit's command id is derived from its request key, so the outbox or the log answers a repeat for as long as
 * the command is there: much longer than the key journal's ten minutes. After those ten minutes, the same key with the
 * same type and a different payload used to get the old command's answer while the new payload was silently dropped. So
 * each keyed submit writes the hash of its type, payload and expected revision under its command id, before the command
 * is made (a crash after the log took the command still finds it), and a repeat whose hash differs is `key-reused`.
 *
 * Kept in the project's own store as one small document, `binding.keyed-submits`: the newest `KEPT` entries, as
 * `[commandId, hash]` pairs. A hash of an invitation's redeem leaves its secret out, so no secret is folded into it.
 * A command older than the entries kept (or made before this pass) has no hash, and is answered as before: by its type.
 */

const DOC = 'binding.keyed-submits';
const KEPT = 1000;
const ID = /^[A-Za-z0-9_-]{8,80}$/, HASH = /^[0-9a-f]{64}$/;

/** The hash a repeat is compared by: the type, the payload (an invitation's secret left out) and the expected revision. */
export function submitHash(type: string, payload: unknown, expectedRevision: number | undefined): string {
  let kept = payload;
  if (type === 'invite.redeem' && payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const { secret: _secret, ...rest } = payload as Record<string, unknown>;
    kept = rest;
  }
  let text: string;
  try { text = canonicalJson({ type, payload: kept, expectedRevision: expectedRevision ?? null }); } catch { text = JSON.stringify({ type, payload: kept, expectedRevision: expectedRevision ?? null }); }
  return sha256Hex(Buffer.from(text, 'utf8'));
}

function read(store: ProjectStore): Array<[string, string]> {
  let raw: unknown;
  try { raw = JSON.parse(store.keyValue.get(DOC) ?? '[]'); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is [string, string] => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && ID.test(e[0]) && typeof e[1] === 'string' && HASH.test(e[1]));
}

/** The hash a keyed submit wrote for this command id, or null when none is kept. */
export function readKeyedHash(store: ProjectStore, commandId: string): string | null {
  for (const [id, hash] of read(store)) if (id === commandId) return hash;
  return null;
}

/** Written before the command is made; one write of the store, replacing any earlier entry for the same id. */
export function writeKeyedHash(store: ProjectStore, commandId: string, hash: string): void {
  const next = read(store).filter(([id]) => id !== commandId);
  next.push([commandId, hash]);
  store.keyValue.set(DOC, JSON.stringify(next.slice(-KEPT)));
}
