import { hkdfSync } from 'node:crypto';
import { privateKeyFromProtobuf } from '@libp2p/crypto/keys';
import type { PrivateKey } from '@libp2p/interface';
import type { CollabBody } from '../../../shared/collab/ipc.js';
import { delegationBodySchema, type SignedStatement } from '../../../shared/collab/protocol.js';
import { fromB64url, utf8 } from '../core/bytes.js';
import { deviceKeyFromMarshalled, openStatement } from '../core/identity.js';
import type { LocalIdentity } from '../session/local.js';

/**
 * This device's identity as the engine holds it (Shared projects package 2D): handed over by the service with
 * `identity.provide` (from the identity service's `engineIdentity()`), kept in this process's memory only, and dropped
 * (its bytes zeroed where this code holds them) when networking goes off or the service says to forget it. The engine
 * never reads a key from disk, never writes one, and no reply, event or log line carries one.
 *
 * Each project's cursor key (2C's `cursorKey`, which seals the cursors a host gives its members) is derived from the
 * device key with HKDF and the project's id, so it is the same after every restart without being stored anywhere, and is
 * held only while the identity is.
 */

export interface HeldIdentity {
  local: LocalIdentity;
  /** The same key as libp2p wants it, for the peer node. */
  libp2pKey: PrivateKey;
  /** The delegation's own sequence: a replacement must be newer. */
  delegationSeq: number;
  revocations: SignedStatement[];
}

export type OpenedIdentity = { ok: true; held: HeldIdentity } | { ok: false; code: 'identity-mismatch'; message: string };

/** Opens what `identity.provide` carries, checking that the key, the delegation and the ids all name the same device and person. */
export function openIdentity(body: CollabBody<'identity.provide'>): OpenedIdentity {
  const bad = (message: string): OpenedIdentity => ({ ok: false, code: 'identity-mismatch', message });
  const bytes = fromB64url(body.deviceKey);
  if (!bytes || bytes.byteLength > 256) return bad('The device key is not in the expected form.');
  let libp2pKey: PrivateKey, device: LocalIdentity['device'];
  try {
    libp2pKey = privateKeyFromProtobuf(bytes);
    device = deviceKeyFromMarshalled(bytes);
  } catch {
    return bad('The device key is not in the expected form.');
  } finally {
    bytes.fill(0);
  }
  if (libp2pKey.type !== 'Ed25519' || device.deviceId !== body.deviceId) { device.seed.fill(0); return bad('The device key is not the device the identity names.'); }
  const opened = openStatement(body.delegation, delegationBodySchema);
  if (!opened.ok || opened.body.personId !== body.personId || opened.body.deviceId !== body.deviceId) {
    device.seed.fill(0);
    return bad('The delegation is not signed by the person for this device.');
  }
  return {
    ok: true,
    held: { local: { personId: body.personId, label: body.label, device, delegation: body.delegation }, libp2pKey, delegationSeq: opened.body.seq, revocations: [...body.revocations] },
  };
}

/** A newer delegation for the held device (after `floor-too-low`); null when it is not one. */
export function checkReplacement(held: HeldIdentity, delegation: SignedStatement): number | null {
  const opened = openStatement(delegation, delegationBodySchema);
  if (!opened.ok || opened.body.personId !== held.local.personId || opened.body.deviceId !== held.local.device.deviceId) return null;
  return opened.body.seq > held.delegationSeq ? opened.body.seq : null;
}

/** Zeroes the key bytes this code holds; libp2p's own copy goes with the stopped node. */
export function dropIdentity(held: HeldIdentity): void {
  held.local.device.seed.fill(0);
  try { (held.libp2pKey as unknown as { raw?: Uint8Array }).raw?.fill(0); } catch { /* not ours to change */ }
}

/** A project's cursor key: HKDF-SHA-256 of the device key, bound to the project's id. */
export function cursorKeyFor(held: HeldIdentity, projectId: string): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', held.local.device.seed, utf8('lattice-collab/cursor-key/v1'), utf8(projectId), 32));
}
