import fs from 'node:fs';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { z } from 'zod/v3';
import { DEVICE_ID_RE, HASH_RE, INCARNATION_ID_RE, PERSON_ID_RE, SHARED_PROJECT_ID_RE, type DeviceId } from '../../../shared/collab/ids.js';
import { LIFECYCLE_FILE_MAX, type BackupInfo } from '../../../shared/collab/lifecycle.js';
import type { LogEvent } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import { buf, concat, hmac, sameBytes, utf8 } from '../core/bytes.js';
import { ProjectLog, eventHash } from '../core/log.js';
import { MemoryLogStore } from '../core/store.js';
import { committedBlobs, readDocRows, readLogRows, restoreRows, type DocRows, type LogRows, type OutcomeRow } from '../store/archive-rows.js';
import { LOCAL_CALLER } from '../store/blobs.js';
import { projectPaths } from '../store/paths.js';
import { ProjectStore } from '../store/project-store.js';

/**
 * A shared project's backup (Shared projects package 7B; BRIEF.md 14): the authoritative record of a hosted project, in
 * one file encrypted with a passphrase the person chooses.
 *
 * What is in it: a versioned manifest (project, lineage, epoch, host, the checkpoint the backup was taken at, the event
 * range, counts, who made it and when), the log's events from the first, every stored outcome and the deduplication
 * floor (so a restored host still answers a retried command from its record), the state at the checkpoint, the documents'
 * accepted updates with their epochs and heads, and the committed content with the records that reference it. What is
 * never in it: any key. Identity recovery secrets have their own backup (core/backup.ts), and a device key or provider
 * sign-in is never part of a project.
 *
 * Only the host makes one: a member's device holds what it was permitted, not the record (its export is lifecycle/export.ts).
 *
 * Format, version 1 (integers one byte), the identity backup's construction with its own magic:
 *   magic "LATTICE-PROJBACK" (16) | version | kdf (1 = scrypt) | log2 N | r | p | salt (16) | nonce (12) | check (32)
 *   | AES-256-GCM ciphertext of gzip(JSON package) | tag (16)
 * scrypt(passphrase, salt) gives 64 bytes: the AES key and the key of `check`, an HMAC over the header before it that tells
 * a wrong passphrase from a damaged file. The whole header is the GCM additional data. Node's own `crypto` throughout.
 *
 * A restore checks, before writing anything: the format and version, the passphrase, the tag, the package's shape, that
 * every event follows the one before it (sequence, previous hash, its own hash), that replaying the events reaches the
 * checkpoint the manifest names, that every outcome names an event the log has, and that every piece of content and every
 * document update hashes to its name. Only then is it written, into an empty store, in one transaction.
 */

const MAGIC = utf8('LATTICE-PROJBACK');
export const PROJECT_BACKUP_VERSION = 1;
const KDF_SCRYPT = 1;
const PREFIX_BYTES = MAGIC.byteLength + 5 + 16 + 12;
const HEADER_BYTES = PREFIX_BYTES + 32;
const TAG_BYTES = 16;
export const PROJECT_BACKUP_FORMAT = 'lattice-project-backup';

export type Cost = { logN: number; r: number; p: number };
/** OWASP's scrypt baseline, as the identity backup: once per backup or restore. */
export const PROJECT_BACKUP_COST: Cost = { logN: 17, r: 8, p: 1 };
const COST_FLOOR: Cost = { logN: 14, r: 8, p: 1 };
const MAX_MEMORY = 2 * 128 * 2 ** PROJECT_BACKUP_COST.logN * PROJECT_BACKUP_COST.r;
const MAX_WORK = 2 * 2 ** PROJECT_BACKUP_COST.logN * PROJECT_BACKUP_COST.r * PROJECT_BACKUP_COST.p;
/** Committed content carried in one backup; a project with more is refused (`too-large`) rather than cut short. */
export const BACKUP_CONTENT_MAX = 192 * 1024 * 1024;

export class BackupError extends Error {
  readonly code: 'not-a-backup' | 'unsupported' | 'wrong-passphrase' | 'tampered' | 'inconsistent' | 'too-large' | 'exists' | 'invalid';
  constructor(code: BackupError['code'], message: string) { super(message); this.code = code; }
}

function costAllowed(cost: Cost): boolean {
  if (![cost.logN, cost.r, cost.p].every((v) => Number.isInteger(v))) return false;
  if (cost.logN < COST_FLOOR.logN || cost.r < COST_FLOOR.r || cost.p < COST_FLOOR.p || cost.logN > 30) return false;
  const N = 2 ** cost.logN;
  return 128 * N * cost.r <= MAX_MEMORY && N * cost.r * cost.p <= MAX_WORK;
}

function derive(passphrase: string, salt: Uint8Array, cost: Cost): { key: Buffer; check: Buffer } {
  const N = 2 ** cost.logN;
  const out = scryptSync(passphrase.normalize('NFC'), salt, 64, { N, r: cost.r, p: cost.p, maxmem: 128 * N * cost.r * 2 + 16 * 1024 * 1024 });
  return { key: out.subarray(0, 32), check: out.subarray(32) };
}

/** Encrypts a package's bytes. */
export function sealBackup(plaintext: Uint8Array, passphrase: string, cost: Cost = PROJECT_BACKUP_COST): Uint8Array {
  if (typeof passphrase !== 'string' || passphrase.length < 1 || passphrase.length > 1024) throw new BackupError('invalid', 'A backup passphrase is 1 to 1024 characters.');
  if (!costAllowed(cost)) throw new BackupError('invalid', 'The backup cost is outside the bounds.');
  const salt = randomBytes(16), nonce = randomBytes(12);
  const prefix = concat(MAGIC, new Uint8Array([PROJECT_BACKUP_VERSION, KDF_SCRYPT, cost.logN, cost.r, cost.p]), salt, nonce);
  const { key, check } = derive(passphrase, salt, cost);
  const header = concat(prefix, hmac(check, prefix));
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(buf(header));
  const body = Buffer.concat([cipher.update(buf(plaintext)), cipher.final()]);
  return concat(header, body, cipher.getAuthTag());
}

/** Decrypts a backup file's bytes: a wrong passphrase, a changed byte and another kind of file are each refused by name. */
export function openBackup(bytes: Uint8Array, passphrase: string): Uint8Array {
  if (bytes.byteLength < HEADER_BYTES + TAG_BYTES + 2 || !sameBytes(bytes.subarray(0, MAGIC.byteLength), MAGIC)) throw new BackupError('not-a-backup', 'This is not a project backup from Lattice Aspect.');
  const at = MAGIC.byteLength;
  const version = bytes[at]!, kdf = bytes[at + 1]!;
  if (version !== PROJECT_BACKUP_VERSION || kdf !== KDF_SCRYPT) throw new BackupError('unsupported', `This backup was made by a newer version (format ${version}).`);
  const cost = { logN: bytes[at + 2]!, r: bytes[at + 3]!, p: bytes[at + 4]! };
  if (!costAllowed(cost)) throw new BackupError('not-a-backup', 'The backup asks for key derivation settings outside the allowed range.');
  const salt = bytes.subarray(at + 5, at + 21), nonce = bytes.subarray(at + 21, at + 33);
  const prefix = bytes.subarray(0, PREFIX_BYTES), header = bytes.subarray(0, HEADER_BYTES);
  const { key, check } = derive(passphrase, salt, cost);
  if (!sameBytes(hmac(check, prefix), bytes.subarray(PREFIX_BYTES, HEADER_BYTES))) throw new BackupError('wrong-passphrase', 'The passphrase is wrong, or the backup was changed.');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, buf(nonce));
    decipher.setAAD(buf(header));
    decipher.setAuthTag(buf(bytes.subarray(bytes.byteLength - TAG_BYTES)));
    return new Uint8Array(Buffer.concat([decipher.update(buf(bytes.subarray(HEADER_BYTES, bytes.byteLength - TAG_BYTES))), decipher.final()]));
  } catch {
    throw new BackupError('tampered', 'The backup was changed or damaged after it was made.');
  }
}

// ---------------------------------------------------------------- the package

const hex = z.string().regex(HASH_RE);
const b64 = z.string().regex(/^[A-Za-z0-9_-]*$/);
const manifestSchema = z.object({
  projectId: z.string().regex(SHARED_PROJECT_ID_RE), name: z.string().max(200), incarnationId: z.string().regex(INCARNATION_ID_RE), epoch: z.number().int().min(1),
  hostDeviceId: z.string().regex(DEVICE_ID_RE), checkpoint: z.object({ seq: z.number().int().min(0), hash: hex.nullable() }).strict(),
  events: z.object({ from: z.number().int().min(0), to: z.number().int().min(0) }).strict(), outcomes: z.number().int().min(0), dedupFloor: z.number().int().min(0),
  blobs: z.number().int().min(0), documents: z.object({ entries: z.number().int().min(0), epochs: z.number().int().min(0) }).strict(),
  madeAt: z.number().int().min(0), madeBy: z.object({ personId: z.string().regex(PERSON_ID_RE), deviceId: z.string().regex(DEVICE_ID_RE) }).strict(),
  provenance: z.literal('host'),
}).strict();
const packageSchema = z.object({
  format: z.literal(PROJECT_BACKUP_FORMAT), v: z.literal(1), manifest: manifestSchema,
  log: z.object({
    events: z.array(z.record(z.unknown())).max(5_000_000),
    outcomes: z.array(z.object({ commandKey: z.string().min(1).max(300), commandHash: hex, basisSeq: z.number().int().min(0), status: z.enum(['accepted', 'rejected']), seq: z.number().int().min(1).nullable(), body: z.string().max(70_000) }).strict()).max(5_000_000),
    dedupFloor: z.number().int().min(0),
  }).strict(),
  docs: z.object({
    entries: z.array(z.object({ docId: z.string().min(1).max(160), epoch: z.number().int().min(0), seq: z.number().int().min(0), hash: hex, author: z.string().max(400), bytes: b64, appendedAt: z.number().int().min(0) }).strict()).max(2_000_000),
    epochs: z.array(z.object({ docId: z.string().min(1).max(160), epoch: z.number().int().min(0), snapshotSeq: z.number().int().min(0).nullable(), snapshot: b64.nullable(), cursor: z.number().int().nullable() }).strict()).max(200_000),
    heads: z.array(z.object({ docId: z.string().min(1).max(160), lastSeq: z.number().int().min(0) }).strict()).max(100_000),
  }).strict(),
  blobs: z.array(z.object({ hash: hex, length: z.number().int().min(0), refs: z.array(z.string().min(1).max(240)).max(4096), data: b64 }).strict()).max(1_000_000),
}).strict();
type Package = z.infer<typeof packageSchema>;
export type BackupManifest = z.infer<typeof manifestSchema>;

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const toB64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const fromB64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

/**
 * The package of a hosted project, from its store and the host's state (the log's current state, which the caller holds
 * open). Throws `too-large` past the content bound and `inconsistent` if the stored log does not reach the state's head.
 */
export async function buildBackupPackage(store: ProjectStore, input: { state: Readonly<ProjectState>; madeBy: { personId: string; deviceId: string }; now: number }): Promise<{ bytes: Uint8Array; manifest: BackupManifest }> {
  const log = readLogRows(store.database);
  const state = input.state;
  if (log.events.length !== state.head.seq || (log.events.at(-1)?.hash ?? null) !== state.head.hash) throw new BackupError('inconsistent', 'The stored log does not reach the project\'s current state; nothing was written.');
  const docs = readDocRows(store.database);
  const blobs: Package['blobs'] = [];
  let total = 0;
  for (const b of committedBlobs(store.database)) {
    total += b.length;
    if (total > BACKUP_CONTENT_MAX) throw new BackupError('too-large', `The project holds more than ${BACKUP_CONTENT_MAX / (1024 * 1024)} MiB of content, more than one backup carries.`);
    const file = await store.blobs.availablePath(b.hash, { local: LOCAL_CALLER });
    const data = fs.readFileSync(file);
    if (sha(data) !== b.hash) throw new BackupError('inconsistent', 'Some content in the store does not match its name; nothing was written. Its owner can check the store.');
    blobs.push({ hash: b.hash, length: b.length, refs: b.refs, data: toB64(data) });
  }
  const manifest: BackupManifest = {
    projectId: state.projectId, name: state.name, incarnationId: state.authority.incarnationId, epoch: state.authority.epoch, hostDeviceId: state.authority.hostDeviceId,
    checkpoint: { seq: state.head.seq, hash: state.head.hash }, events: { from: log.events.length ? 1 : 0, to: state.head.seq }, outcomes: log.outcomes.length, dedupFloor: log.dedupFloor,
    blobs: blobs.length, documents: { entries: docs.entries.length, epochs: docs.epochs.length }, madeAt: input.now, madeBy: { personId: input.madeBy.personId, deviceId: input.madeBy.deviceId },
    provenance: 'host',
  };
  const pkg: Package = {
    format: PROJECT_BACKUP_FORMAT, v: 1, manifest,
    log: { events: log.events as unknown as Array<Record<string, unknown>>, outcomes: log.outcomes as Package['log']['outcomes'], dedupFloor: log.dedupFloor },
    docs: {
      entries: docs.entries.map((d) => ({ docId: d.docId, epoch: d.epoch, seq: d.seq, hash: d.hash, author: d.author, bytes: toB64(d.bytes), appendedAt: d.appendedAt })),
      epochs: docs.epochs.map((d) => ({ docId: d.docId, epoch: d.epoch, snapshotSeq: d.snapshotSeq, snapshot: d.snapshot ? toB64(d.snapshot) : null, cursor: d.cursor })),
      heads: docs.heads,
    },
    blobs,
  };
  const plaintext = gzipSync(Buffer.from(JSON.stringify(pkg), 'utf8'));
  if (plaintext.byteLength > LIFECYCLE_FILE_MAX) throw new BackupError('too-large', 'The backup would be larger than one file this version writes.');
  return { bytes: new Uint8Array(plaintext), manifest };
}

/** What a checked backup holds, ready to write. */
export interface CheckedBackup {
  manifest: BackupManifest;
  log: LogRows;
  state: ProjectState;
  docs: DocRows;
  blobs: Array<{ hash: string; length: number; refs: string[]; data: Uint8Array }>;
}

/** Opens and checks a backup completely. Nothing is written. */
export function checkBackup(file: Uint8Array, passphrase: string, expect: { projectId: string }): CheckedBackup {
  const plain = openBackup(file, passphrase);
  let pkg: Package;
  try {
    const text = gunzipSync(plain, { maxOutputLength: LIFECYCLE_FILE_MAX }).toString('utf8');
    const parsed = packageSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error('shape');
    pkg = parsed.data;
  } catch {
    throw new BackupError('inconsistent', 'The backup decrypted, but what is inside is not a project backup this version reads.');
  }
  const m = pkg.manifest;
  if (m.projectId !== expect.projectId) throw new BackupError('inconsistent', 'This backup is of another shared project.');
  const events = pkg.log.events as unknown as LogEvent[];
  // the chain: contiguous from 1, each linked to the one before, each hashing to itself, all of this project and lineage
  let prev: string | null = null;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.seq !== i + 1 || e.prevHash !== prev || eventHash(e) !== e.hash || e.projectId !== m.projectId) throw new BackupError('inconsistent', `The backup's history is broken at event ${i + 1}; nothing was restored.`);
    prev = e.hash;
  }
  if (events.length !== m.checkpoint.seq || prev !== m.checkpoint.hash || m.events.to !== events.length) throw new BackupError('inconsistent', 'The backup\'s history does not reach the checkpoint its manifest names.');
  // replaying the events reaches the state the backup says it was taken at
  const memory = new MemoryLogStore();
  for (const e of events) memory.appendRaw(e);
  const replay = ProjectLog.open(memory, { localDeviceId: m.hostDeviceId as DeviceId });
  const state = replay.state as ProjectState | null;
  if (events.length && (!state || replay.readOnlyReason)) throw new BackupError(replay.readOnlyReason?.includes('does not know') ? 'unsupported' : 'inconsistent', 'The backup\'s history does not replay in this version; nothing was restored.');
  if (!state || state.head.seq !== m.checkpoint.seq || state.head.hash !== m.checkpoint.hash || state.authority.incarnationId !== m.incarnationId) throw new BackupError('inconsistent', 'Replaying the backup does not reach the checkpoint it names.');
  const seqs = new Set(events.map((e) => e.seq));
  for (const o of pkg.log.outcomes) {
    if (o.seq !== null && !seqs.has(o.seq)) throw new BackupError('inconsistent', 'The backup names an outcome for an event it does not hold.');
    try { JSON.parse(o.body); } catch { throw new BackupError('inconsistent', 'The backup holds an outcome that cannot be read.'); }
  }
  const blobs = pkg.blobs.map((b) => {
    const data = fromB64(b.data);
    if (data.byteLength !== b.length || sha(data) !== b.hash) throw new BackupError('inconsistent', 'Some content in the backup does not match its name; nothing was restored.');
    return { hash: b.hash, length: b.length, refs: b.refs, data };
  });
  const entries = pkg.docs.entries.map((d) => {
    const bytes = fromB64(d.bytes);
    if (sha(bytes) !== d.hash) throw new BackupError('inconsistent', 'A document update in the backup does not match its hash; nothing was restored.');
    return { ...d, bytes };
  });
  const docs: DocRows = { entries, epochs: pkg.docs.epochs.map((d) => ({ ...d, snapshot: d.snapshot === null ? null : fromB64(d.snapshot) })), heads: pkg.docs.heads };
  return { manifest: m, log: { events, outcomes: pkg.log.outcomes as OutcomeRow[], dedupFloor: pkg.log.dedupFloor }, state, docs, blobs };
}

/**
 * Writes a checked backup into an empty store under `root` (`exists` when the project already has a folder there), then
 * opens the written log again and confirms it reaches the checkpoint. A failure removes what was written.
 */
export async function restoreBackup(root: string, checked: CheckedBackup): Promise<{ headSeq: number; headHash: string | null }> {
  const projectId = checked.manifest.projectId;
  if (ProjectStore.handles(root, projectId) > 0 || fs.existsSync(projectPaths(root, projectId).dir)) throw new BackupError('exists', 'This device already holds this project; a backup is restored only where it is not.');
  const store = await ProjectStore.open(root, projectId);
  let ok = false;
  try {
    restoreRows(store.database, { log: checked.log, snapshot: checked.state, docs: checked.docs });
    for (const b of checked.blobs) {
      const [first, ...more] = b.refs;
      await store.blobs.put(b.data, { length: b.length, hash: b.hash }, { local: LOCAL_CALLER, ...(first ? { ref: first } : {}) });
      for (const ref of more) store.blobs.addRef(b.hash, ref);
    }
    const reopened = ProjectLog.open(store.log, { localDeviceId: checked.manifest.hostDeviceId as DeviceId });
    const head = reopened.state?.head ?? { seq: 0, hash: null };
    if (head.seq !== checked.manifest.checkpoint.seq || head.hash !== checked.manifest.checkpoint.hash) throw new BackupError('inconsistent', 'The restored log does not reach the checkpoint; it was removed.');
    ok = true;
    return { headSeq: head.seq, headHash: head.hash };
  } finally {
    store.close();
    if (!ok) await ProjectStore.destroy(root, projectId).catch(() => undefined);
  }
}

/** The backups listed for a project (index.json beside them), newest first. */
export const backupInfoOf = (manifest: BackupManifest, backupId: string, bytes: number): BackupInfo => ({
  backupId, projectId: manifest.projectId as BackupInfo['projectId'], createdAt: manifest.madeAt, bytes, headSeq: manifest.checkpoint.seq, headHash: manifest.checkpoint.hash,
  events: manifest.events.to, blobs: manifest.blobs, documents: manifest.documents.entries, madeBy: manifest.madeBy.deviceId as BackupInfo['madeBy'],
});
