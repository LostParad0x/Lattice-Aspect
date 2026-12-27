import { createCipheriv, createDecipheriv, scryptSync } from 'node:crypto';
import { z } from 'zod/v3';
import { labelSchema, personIdSchema, secretSchema } from '../../../shared/collab/ids.js';
import { buf, canonicalBytes, concat, fromB64url, hmac, parseBoundedJson, sameBytes, toB64url, utf8, type RandomSource } from './bytes.js';
import { personKeyFromSeed, type PersonKey } from './identity.js';

/**
 * The identity backup (docs/collab/ARCHITECTURE.md, decision 7). DPAPI ties a stored key to one Windows sign-in, so a
 * person can lose their key with their PC; this file lets them get it back with a passphrase they chose. It holds the
 * person key and the highest statement sequence they had issued, and nothing else: never a device key, never a provider
 * token, never a delegation (restoring authorises no old device: identity.ts `beginRestoredIdentity`).
 *
 * Format, version 1 (all integers one byte):
 *   magic "LATTICE-IDENTITY" (16) | version | kdf (1 = scrypt) | log2 N | r | p | salt (16) | nonce (12) | check (32)
 *   | ciphertext | GCM tag (16)
 * The key material is scrypt(passphrase, salt) to 64 bytes: the first 32 are the AES-256-GCM key, the last 32 make
 * `check`, an HMAC over the header before it, which tells a wrong passphrase apart from a damaged file. The whole header
 * is the GCM additional data, so no header byte can be changed without the file being refused.
 */

const MAGIC = utf8('LATTICE-IDENTITY');
export const IDENTITY_BACKUP_VERSION = 1;
const KDF_SCRYPT = 1;
const PREFIX_BYTES = MAGIC.byteLength + 5 + 16 + 12;
const HEADER_BYTES = PREFIX_BYTES + 32;
const TAG_BYTES = 16;

/** OWASP's scrypt baseline (N = 2^17, r = 8, p = 1): about 128 MiB and a fraction of a second, once per backup or restore. */
export const BACKUP_COST = { logN: 17, r: 8, p: 1 } as const;
/**
 * What a file may ask for: at least the floor below, and at most twice the default in memory (128 * N * r bytes, so
 * 256 MiB) and twice it in work (N * r * p). A hostile file therefore costs a restore no more than two ordinary ones
 * (fix pass, 2026-11-22: the earlier bounds allowed about 512 MiB and sixteen times the work).
 */
const COST_FLOOR = { logN: 14, r: 8, p: 1 } as const;
const MAX_MEMORY = 2 * 128 * 2 ** BACKUP_COST.logN * BACKUP_COST.r;
const MAX_WORK = 2 * 2 ** BACKUP_COST.logN * BACKUP_COST.r * BACKUP_COST.p;

/** Whether a cost is inside the bounds; checked before anything is derived, for files read and files written. */
function costAllowed(cost: Cost): boolean {
  if (![cost.logN, cost.r, cost.p].every((v) => Number.isInteger(v))) return false;
  if (cost.logN < COST_FLOOR.logN || cost.r < COST_FLOOR.r || cost.p < COST_FLOOR.p || cost.logN > 30) return false;
  const N = 2 ** cost.logN;
  return 128 * N * cost.r <= MAX_MEMORY && N * cost.r * cost.p <= MAX_WORK;
}

const plaintextSchema = z.object({
  v: z.literal(1),
  kind: z.literal('person-identity'),
  personId: personIdSchema,
  seed: secretSchema,
  seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  label: labelSchema.optional(),
}).strict();

export interface IdentityBackupContent {
  person: PersonKey;
  /** The highest delegation or revocation sequence the person had issued when the backup was made. */
  seq: number;
  label?: string;
}

export type BackupOpen =
  | { ok: true; person: PersonKey; seq: number; label: string | null }
  | { ok: false; code: 'malformed' | 'unsupported' | 'wrong-passphrase' | 'tampered' | 'inconsistent'; detail: string };

type Cost = { logN: number; r: number; p: number };

function derive(passphrase: string, salt: Uint8Array, cost: Cost): { key: Buffer; check: Buffer } {
  const N = 2 ** cost.logN;
  const out = scryptSync(passphrase.normalize('NFC'), salt, 64, { N, r: cost.r, p: cost.p, maxmem: 128 * N * cost.r * 2 + 16 * 1024 * 1024 });
  return { key: out.subarray(0, 32), check: out.subarray(32) };
}

function checkPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length === 0 || passphrase.length > 1024) throw new Error('a backup passphrase is 1 to 1024 characters');
}

/** Encrypts a person key into a backup file. Bytes out; where they go is the caller's choice. */
export function encodeIdentityBackup(content: IdentityBackupContent, passphrase: string, random: RandomSource, cost: Cost = BACKUP_COST): Uint8Array {
  checkPassphrase(passphrase);
  if (!costAllowed(cost)) throw new Error('the backup cost is outside the bounds (at most twice the default memory and work)');
  const plaintext = canonicalBytes(plaintextSchema.parse({ v: 1, kind: 'person-identity', personId: content.person.personId, seed: toB64url(content.person.seed), seq: content.seq, ...(content.label ? { label: content.label } : {}) }));
  const salt = random(16), nonce = random(12);
  const prefix = concat(MAGIC, new Uint8Array([IDENTITY_BACKUP_VERSION, KDF_SCRYPT, cost.logN, cost.r, cost.p]), salt, nonce);
  const { key, check } = derive(passphrase, salt, cost);
  const header = concat(prefix, hmac(check, prefix));
  const cipher = createCipheriv('aes-256-gcm', key, buf(nonce));
  cipher.setAAD(buf(header));
  const body = Buffer.concat([cipher.update(buf(plaintext)), cipher.final()]);
  return concat(header, body, cipher.getAuthTag());
}

/** Opens a backup file. A wrong passphrase, a changed byte and a file of another kind are each refused with a reason. */
export function decodeIdentityBackup(bytes: Uint8Array, passphrase: string): BackupOpen {
  checkPassphrase(passphrase);
  if (bytes.byteLength < HEADER_BYTES + TAG_BYTES + 2 || bytes.byteLength > 64 * 1024) return { ok: false, code: 'malformed', detail: 'This is not an identity backup.' };
  if (!sameBytes(bytes.subarray(0, MAGIC.byteLength), MAGIC)) return { ok: false, code: 'malformed', detail: 'This is not an identity backup.' };
  const at = MAGIC.byteLength;
  const version = bytes[at]!, kdf = bytes[at + 1]!;
  if (version !== IDENTITY_BACKUP_VERSION || kdf !== KDF_SCRYPT) return { ok: false, code: 'unsupported', detail: `This backup was made by a newer version (format ${version}).` };
  const cost = { logN: bytes[at + 2]!, r: bytes[at + 3]!, p: bytes[at + 4]! };
  if (!costAllowed(cost)) return { ok: false, code: 'malformed', detail: 'The backup asks for key derivation settings outside the allowed range.' };
  const salt = bytes.subarray(at + 5, at + 21), nonce = bytes.subarray(at + 21, at + 33);
  const prefix = bytes.subarray(0, PREFIX_BYTES), header = bytes.subarray(0, HEADER_BYTES);
  const { key, check } = derive(passphrase, salt, cost);
  if (!sameBytes(hmac(check, prefix), bytes.subarray(PREFIX_BYTES, HEADER_BYTES))) return { ok: false, code: 'wrong-passphrase', detail: 'The passphrase is wrong, or the backup was changed.' };
  let plaintext: Uint8Array;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, buf(nonce));
    decipher.setAAD(buf(header));
    decipher.setAuthTag(buf(bytes.subarray(bytes.byteLength - TAG_BYTES)));
    plaintext = new Uint8Array(Buffer.concat([decipher.update(buf(bytes.subarray(HEADER_BYTES, bytes.byteLength - TAG_BYTES))), decipher.final()]));
  } catch {
    return { ok: false, code: 'tampered', detail: 'The backup was changed or damaged after it was made.' };
  }
  const parsed = parseBoundedJson(plaintext, 8 * 1024, 2);
  const content = parsed.ok ? plaintextSchema.safeParse(parsed.value) : null;
  if (!content?.success) return { ok: false, code: 'malformed', detail: 'The backup decrypted, but its contents are not an identity.' };
  const seed = fromB64url(content.data.seed);
  const person = seed ? personKeyFromSeed(seed) : null;
  if (!person || person.personId !== content.data.personId) return { ok: false, code: 'inconsistent', detail: 'The key in the backup does not match the identity it names.' };
  return { ok: true, person, seq: content.data.seq, label: content.data.label ?? null };
}
