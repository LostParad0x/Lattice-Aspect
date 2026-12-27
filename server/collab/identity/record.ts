import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v3';
import { DEVICE_ID_RE, PERSON_ID_RE, deviceIdSchema, msSchema, personIdSchema, seqSchema } from '../../../shared/collab/ids.js';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import { signedStatementSchema } from '../../../shared/collab/protocol.js';
import { avatarSchema, type IdentityBlocked, type IdentityReadFailure, type RetiredIdentity } from '../../../shared/collab/identity-api.js';
import { renameWithRetry, writeFileDurable } from '../../lib/durable-write.js';
import { IdentityError, busy } from './errors.js';

/**
 * The identity's public file (package 1D): `data/collab/identity/identity.json`, written whole and atomically. It holds
 * only what anyone may see: the person and device ids, the labels, the statements the person signed (delegations and
 * revocations, which are public by design), the identities retired here, and which key files are current. The private
 * keys are each in their own SecretStore file beside it (`person-key.<n>.json`, `device-key.<n>.json`), never here.
 *
 * Key files are numbered and never overwritten: a new key goes into a new file, created exclusively, and the identity
 * file, written last, says which files are current. So a failure while replacing an identity leaves the old one exactly as
 * it was, and the write of this file is the moment the change happens. Files no longer named are moved into `retired/`
 * beside it, after the identity file that records the retired identity is written, and never deleted.
 *
 * Third fix pass (2026-11-22): every way a read of this file or of a key file can fail goes through one classifier
 * (classifyReadError) and one table (READ_FAILURE_TABLE), which the service follows for both kinds of file and a test
 * drives row by row. Each read also gives a stamp of the bytes read, which the service compares before every write, so a
 * second Lattice Aspect on the same data folder never has its change written over unseen. Paths that leave this module
 * are relative to the data folder.
 */

export const IDENTITY_DIR = 'collab/identity';
export const IDENTITY_FILE = `${IDENTITY_DIR}/identity.json`;
export const IDENTITY_FILE_VERSION = 1;
export type KeyKind = 'person' | 'device';
/** Relative to the data folder with forward slashes, as SecretStore takes it. */
export const keyFile = (kind: KeyKind, n: number): string => `${IDENTITY_DIR}/${kind}-key.${n}.json`;
const KEY_FILE_RE = /^(person|device)-key\.(\d{1,9})\.json$/;

/** Bounds on the lists the file keeps. Past one, a change is refused with the reason, never cut short. */
export const IDENTITY_BOUNDS = { issued: 512, revocations: 512, knownRevocations: 64, retired: 64 } as const;

// ---------------------------------------------------------------- the failure table

/**
 * How one read of the identity file or of a key file came out when it did not work: the rows of the failure table.
 * `folder` (a folder on the way to the identity file) is not a row of its own: it is what judging a `not-a-file`,
 * `denied` or `io` read of the identity file can find (judgeIdentityFile).
 */
export type ReadFailure = Exclude<IdentityReadFailure, 'folder'>;

/** What the page sees: a state, a key's state, or BUSY (503, nothing decided, the next read tries again). */
export type PageSees = 'none' | 'BUSY' | 'held' | 'blocked' | 'unreadable' | 'missing' | 'mismatch';

export interface FailureRow {
  /** Retried within the bound (BUSY at once), or decided at once because it does not pass by itself. */
  retried: boolean;
  /**
   * For a retried row, what a failure still there after the bound is: `held` decides nothing (the file may be fine, so
   * only `retry` is offered and every replacement answers BUSY); `lasting` is judged by what is there and opens the
   * confirmed recovery routes.
   */
  afterBound: 'held' | 'lasting' | null;
  /** The identity file: what the page sees at once and after the bound; null where the row cannot happen for it. */
  identity: { atOnce: PageSees; afterBound: PageSees | null } | null;
  /** A key file: the key's state at once and after the bound (the whole state follows from both keys). */
  key: { atOnce: PageSees; afterBound: PageSees | null };
}

/**
 * THE FAILURE TABLE (third fix pass). One row per way a read can fail, for the identity file and the key files alike.
 * The bound is IDENTITY_BLOCKED_AFTER (service.ts): at least 3 failed reads of that file in a row, over at least 3
 * seconds; any read that works clears it. Recovery by what the page sees:
 *
 * - none: create, restore, prepare-device, no confirm.
 * - BUSY: nothing (503); nothing is decided or kept, and the next read tries again. Never lasts past the bound.
 * - held: `retry` only; every replacing route answers BUSY, since the file may be fine.
 * - blocked (not-a-file, refused): restore, fresh, prepare-device with confirm naming the blocked entry; that entry
 *   (only ever `collab/identity/identity.json`) is moved aside, never deleted. blocked (folder): `retry` only;
 *   replacements answer BLOCKED, since nothing outside `collab/identity` is the identity service's to move.
 * - unreadable, partial (a key unreadable, missing or mismatched): restore, fresh, prepare-device, and recover-device
 *   when the person key reads and the device key does not, each with confirm naming the person and device.
 *
 * No destructive route runs on a state that might be transient: BUSY and held refuse them, and what was confirmed must
 * still be what is on disk at the moment of the change (CONFIRM_STALE otherwise).
 */
export const READ_FAILURE_TABLE: Readonly<Record<ReadFailure, FailureRow>> = {
  missing: { retried: false, afterBound: null, identity: { atOnce: 'none', afterBound: null }, key: { atOnce: 'missing', afterBound: null } },
  held: { retried: true, afterBound: 'held', identity: { atOnce: 'BUSY', afterBound: 'held' }, key: { atOnce: 'BUSY', afterBound: 'held' } },
  denied: { retried: true, afterBound: 'lasting', identity: { atOnce: 'BUSY', afterBound: 'blocked' }, key: { atOnce: 'BUSY', afterBound: 'unreadable' } },
  io: { retried: true, afterBound: 'lasting', identity: { atOnce: 'BUSY', afterBound: 'blocked' }, key: { atOnce: 'BUSY', afterBound: 'unreadable' } },
  'not-a-file': { retried: false, afterBound: null, identity: { atOnce: 'blocked', afterBound: null }, key: { atOnce: 'unreadable', afterBound: null } },
  damaged: { retried: false, afterBound: null, identity: { atOnce: 'unreadable', afterBound: null }, key: { atOnce: 'unreadable', afterBound: null } },
  unanswered: { retried: true, afterBound: 'held', identity: null, key: { atOnce: 'BUSY', afterBound: 'held' } },
  'decrypt-refused': { retried: false, afterBound: null, identity: null, key: { atOnce: 'unreadable', afterBound: null } },
  mismatch: { retried: false, afterBound: null, identity: null, key: { atOnce: 'mismatch', afterBound: null } },
};

/** In use, a sharing or lock violation (both EBUSY on Windows), out of handles, try again, a timeout, an interrupted call. */
const HELD_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EAGAIN', 'EWOULDBLOCK', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'EINTR']);
/** Permission refused: for a moment while a scanner holds the file, or for good when it carries another account's permissions. */
const DENIED_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES']);
/** A folder where a file should be, or a file where a folder on the way should be. */
const NOT_A_FILE_CODES: ReadonlySet<string> = new Set(['EISDIR', 'ENOTDIR']);

/** THE CLASSIFIER: what a failed stat, open or read of either kind of file says, by its code. Anything unknown is `io`. */
export function classifyReadError(code: string): Extract<ReadFailure, 'missing' | 'held' | 'denied' | 'io' | 'not-a-file'> {
  if (code === 'ENOENT') return 'missing';
  if (HELD_CODES.has(code)) return 'held';
  if (DENIED_CODES.has(code)) return 'denied';
  if (NOT_A_FILE_CODES.has(code)) return 'not-a-file';
  return 'io';
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'EIO';
const digest = (text: string | Buffer): string => createHash('sha256').update(text).digest('base64url');

// ---------------------------------------------------------------- the record

/**
 * A label as kept in the file (third fix pass): exactly the string that was written, whatever today's rules say of it.
 * A label is never used for authorisation, and the rules for names grow stricter over time, so a label kept under
 * earlier rules is shown cleaned and marked (shared/collab/identity-api.ts displayLabel) but never changed or dropped by
 * a write it was not part of. What is written new was checked by the routes.
 */
const storedLabel = z.string().max(COLLAB_LIMITS.label * 4).nullable();
const issuedSchema = z.object({ deviceId: deviceIdSchema, seq: seqSchema, label: storedLabel, issuedAt: msSchema, statement: signedStatementSchema }).strict();
const revocationEntrySchema = z.object({ seq: seqSchema, floorSeq: seqSchema, devices: z.array(deviceIdSchema).max(COLLAB_LIMITS.revokedDevicesPerStatement), issuedAt: msSchema, statement: signedStatementSchema }).strict();
const retiredSchema = z.object({ personId: personIdSchema, deviceId: deviceIdSchema.nullable(), retiredAt: msSchema, reason: z.enum(['fresh', 'restore', 'prepare-device']) }).strict();
const generation = z.number().int().min(1).max(999_999_999);

export const identityRecordSchema = z.object({
  version: z.literal(IDENTITY_FILE_VERSION),
  role: z.enum(['person', 'device']),
  keys: z.object({ person: generation.nullable(), device: generation }).strict(),
  personId: personIdSchema.nullable(),
  deviceId: deviceIdSchema,
  profile: z.object({ displayName: storedLabel, avatar: avatarSchema }).strict(),
  deviceLabel: storedLabel,
  createdAt: msSchema,
  updatedAt: msSchema,
  /** The next statement sequence the person signs (delegations and revocations share it). 0 on a device-only installation. */
  nextSeq: seqSchema,
  /** This device's delegation: signed here (person role) or imported (device role); null while a device waits for one. */
  delegation: signedStatementSchema.nullable(),
  issued: z.array(issuedSchema).max(IDENTITY_BOUNDS.issued),
  revocations: z.array(revocationEntrySchema).max(IDENTITY_BOUNDS.revocations),
  /** Device role: the person's revocations that came with the delegations imported here. */
  knownRevocations: z.array(signedStatementSchema).max(IDENTITY_BOUNDS.knownRevocations),
  retired: z.array(retiredSchema).max(IDENTITY_BOUNDS.retired),
  lastBackupAt: msSchema.nullable(),
}).strict().superRefine((r, ctx) => {
  if (r.role === 'person' && (r.personId === null || r.keys.person === null || r.delegation === null)) ctx.addIssue({ code: 'custom', message: 'a person identity names its person, its person key and its delegation' });
  if (r.role === 'device' && r.keys.person !== null) ctx.addIssue({ code: 'custom', message: 'a device-only identity holds no person key' });
});
export type IdentityRecord = z.infer<typeof identityRecordSchema>;
export type IssuedEntry = IdentityRecord['issued'][number];
export type RevocationEntry = IdentityRecord['revocations'][number];

/** What could still be read from a damaged identity file, so the identity it named can be shown, confirmed and retired. */
export interface Salvage { personId: string | null; deviceId: string | null; retired: RetiredIdentity[] }

/**
 * What a read of the identity file tells apart. Each but `busy` carries a `stamp`: a digest of the bytes read (`none`
 * for no file, the blocker's `entry` for a blocked one), compared before every write (third fix pass, item 8).
 *
 * - `blocked` straight from readIdentityRecord: an entry of the wrong type on the way, which does not go away by itself.
 *   From the service after the bound: an entry that keeps refusing reads (judgeIdentityFile).
 * - `held`: from the service only, a file held open past the bound.
 * - `busy`: a read that failed for a reason that may pass (`held`, `denied`, `io`), retried within the bound.
 */
export type RecordRead =
  | { kind: 'none'; stamp: string }
  | { kind: 'ok'; record: IdentityRecord; stamp: string }
  | { kind: 'damaged'; salvage: Salvage; stamp: string }
  | { kind: 'too-new'; version: number; stamp: string }
  | { kind: 'blocked'; blocked: IdentityBlocked; stamp: string }
  | { kind: 'held'; code: string; stamp: string }
  | { kind: 'busy'; failure: 'held' | 'denied' | 'io'; code: string };

export const NO_FILE_STAMP = 'none';

function salvage(raw: unknown): Salvage {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const personId = typeof o.personId === 'string' && PERSON_ID_RE.test(o.personId) ? o.personId : null;
  const deviceId = typeof o.deviceId === 'string' && DEVICE_ID_RE.test(o.deviceId) ? o.deviceId : null;
  const retired = Array.isArray(o.retired) ? o.retired.slice(-IDENTITY_BOUNDS.retired).flatMap((r) => { const p = retiredSchema.safeParse(r); return p.success ? [p.data] : []; }) : [];
  return { personId, deviceId, retired };
}

/** Reads the identity file. Reading changes nothing on disk, whatever it finds. */
export function readIdentityRecord(dataDir: string): RecordRead {
  const file = path.join(dataDir, IDENTITY_FILE);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    const code = codeOf(error), failure = classifyReadError(code);
    // an entry of the wrong type on the way is decided at once (the table's `not-a-file` row): it does not go away by
    // itself, whatever code the read gave. Windows answers ENOENT, not ENOTDIR, when a file stands where a folder on the
    // way should be, so even "not there" looks at the folders first (a stat or two, only when the read failed)
    const wrong = wrongTypeOnTheWay(dataDir);
    if (wrong) return wrong;
    if (failure === 'missing') return { kind: 'none', stamp: NO_FILE_STAMP };
    // a code saying "not a file" that the entries on disk no longer bear out is retried like any other I/O failure
    return { kind: 'busy', failure: failure === 'not-a-file' ? 'io' : failure, code };
  }
  const stamp = digest(bytes), text = bytes.toString('utf8');
  let raw: unknown;
  try {
    // a byte-order mark an editor may have added is not part of the JSON
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { kind: 'damaged', salvage: salvage(null), stamp };
  }
  const version = raw && typeof raw === 'object' ? (raw as { version?: unknown }).version : undefined;
  if (typeof version === 'number' && Number.isInteger(version) && version > IDENTITY_FILE_VERSION) return { kind: 'too-new', version, stamp };
  const parsed = identityRecordSchema.safeParse(raw);
  return parsed.success ? { kind: 'ok', record: parsed.data, stamp } : { kind: 'damaged', salvage: salvage(raw), stamp };
}

/** Writes the identity file whole and atomically, and returns the stamp of exactly the bytes written. */
export function writeIdentityRecord(dataDir: string, record: IdentityRecord): string {
  const text = JSON.stringify(identityRecordSchema.parse(record), null, 2);
  writeFileDurable(path.join(dataDir, IDENTITY_FILE), text);
  return digest(Buffer.from(text, 'utf8'));
}

// ---------------------------------------------------------------- judging what stands in the identity file's place

/** The entries on the way to the identity file, relative to the data folder. Only the last is the identity service's own. */
const ON_THE_WAY = ['collab', IDENTITY_DIR, IDENTITY_FILE] as const;

type Stats = fs.BigIntStats;

/**
 * The digest that names one blocker exactly (third fix pass, items 2 and 3): its place, the reason, the code and which
 * entry on disk it is (its type, volume, file index and birth time, where it can be looked at). The confirm carries it
 * back, and the replacement checks it again at the moment of the change, so a confirm given for one blocker never moves
 * another entry aside.
 */
function blockerEntry(rel: string, reason: IdentityBlocked['reason'], code: string, st: Stats | null): string {
  const what = st ? `${st.isDirectory() ? 'folder' : st.isFile() ? 'file' : 'other'}:${st.dev}:${st.ino}:${st.birthtimeNs}` : 'not-looked-at';
  return digest(`lattice-identity-blocker/v1\n${rel}\n${reason}\n${code}\n${what}`);
}

function blocked(reason: IdentityBlocked['reason'], rel: string, code: string, st: Stats | null): Extract<RecordRead, { kind: 'blocked' }> {
  const entry = blockerEntry(rel, reason, code, st);
  return { kind: 'blocked', blocked: { reason, path: rel, code, entry }, stamp: entry };
}

const statOf = (dataDir: string, rel: string): Stats => fs.statSync(path.join(dataDir, rel), { bigint: true });

/** An entry of the wrong type on the way to the identity file, looked at without judging any refusal: a verdict, or null. */
function wrongTypeOnTheWay(dataDir: string): Extract<RecordRead, { kind: 'blocked' }> | null {
  for (const rel of ON_THE_WAY) {
    let st: Stats;
    try { st = statOf(dataDir, rel); } catch { return null; }
    if (rel !== IDENTITY_FILE && !st.isDirectory()) return blocked('folder', rel, 'ENOTDIR', st);
    if (rel === IDENTITY_FILE && !st.isFile()) return blocked('not-a-file', rel, 'EISDIR', st);
  }
  return null;
}

/**
 * What stands in the identity file's place after its reads kept failing past the bound (the table's `afterBound` for the
 * identity file), judged by what is there. A folder on the way that is not a folder, cannot be looked at, or cannot be
 * listed is `folder` (third fix pass, item 3: never moved, never the identity service's to repair). The identity file
 * itself: not a regular file is `not-a-file`; refused or failing for another reason is `refused`; held open is `held`.
 * Null when nothing is there now, so the next read says none.
 */
export function judgeIdentityFile(dataDir: string, readCode: string): Extract<RecordRead, { kind: 'blocked' | 'held' }> | null {
  for (const rel of ON_THE_WAY) {
    let st: Stats;
    try {
      st = statOf(dataDir, rel);
    } catch (error) {
      const code = codeOf(error), failure = classifyReadError(code);
      if (failure === 'missing') return null;
      if (failure === 'held') return { kind: 'held', code, stamp: `held:${code}` };
      return blocked(rel === IDENTITY_FILE ? 'refused' : 'folder', rel, code, null);
    }
    if (rel !== IDENTITY_FILE) {
      if (!st.isDirectory()) return blocked('folder', rel, 'ENOTDIR', st);
      if (rel !== IDENTITY_DIR) continue;
      // the identity folder must also be listable: if it is not, the folder is the problem, not the file in it
      try {
        fs.readdirSync(path.join(dataDir, rel));
      } catch (error) {
        const code = codeOf(error), failure = classifyReadError(code);
        if (failure === 'held') return { kind: 'held', code, stamp: `held:${code}` };
        if (failure !== 'missing') return blocked('folder', rel, code, st);
      }
      continue;
    }
    // the same code as the verdict at once (wrongTypeOnTheWay), so both name the same entry
    if (!st.isFile()) return blocked('not-a-file', rel, 'EISDIR', st);
    if (classifyReadError(readCode) === 'held') return { kind: 'held', code: readCode, stamp: `held:${readCode}` };
    return blocked('refused', rel, readCode, st);
  }
  return null;
}

/**
 * Moves the identity file's blocker aside before a confirmed replacement writes the identity file: renamed beside itself
 * with `.blocked-<time>`, never deleted, so whatever it held can still be looked at. Only ever the identity file's own
 * place (third fix pass, item 3): a blocker anywhere else is refused here too. Returns where it went, relative.
 */
export function moveAsideBlocked(dataDir: string, entry: IdentityBlocked, now: number): string {
  if (entry.path !== IDENTITY_FILE || entry.reason === 'folder') throw new IdentityError('Only the identity file\'s own place is ever moved aside, so nothing was changed.', 'BLOCKED');
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  let target = `${IDENTITY_FILE}.blocked-${stamp}`;
  for (let n = 2; fs.existsSync(path.join(dataDir, target)); n++) target = `${IDENTITY_FILE}.blocked-${stamp}-${n}`;
  renameWithRetry(path.join(dataDir, entry.path), path.join(dataDir, target));
  return target;
}

// ---------------------------------------------------------------- key files

/**
 * A key file as it is now, looked at directly when SecretStore could not read it before its decrypt (second fix pass):
 * SecretStore keeps only its verdict, and a read that failed because Windows held the file reaches it as a damaged file.
 * Classified with the same classifier as the identity file; `well-formed`: it reads now and holds a cipher, so the
 * failure passed (retried like `held`); `damaged`: it reads and is not a key file.
 */
export type KeyFileLook = { failure: Extract<ReadFailure, 'missing' | 'held' | 'denied' | 'io' | 'not-a-file' | 'damaged'> | 'well-formed'; code: string | null };

export function lookAtKeyFile(dataDir: string, kind: KeyKind, n: number): KeyFileLook {
  const file = path.join(dataDir, keyFile(kind, n));
  let text: string;
  try {
    if (!fs.statSync(file).isFile()) return { failure: 'not-a-file', code: null };
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = codeOf(error);
    return { failure: classifyReadError(code), code };
  }
  try {
    const cipher = (JSON.parse(text) as { cipher?: unknown }).cipher;
    return { failure: typeof cipher === 'string' && cipher ? 'well-formed' : 'damaged', code: null };
  } catch {
    return { failure: 'damaged', code: null };
  }
}

/** A damaged identity file is copied aside (the repository's unreadable-file convention) before a replacement is written over it. */
export function copyAsideDamaged(dataDir: string, now: number): void {
  const file = path.join(dataDir, IDENTITY_FILE);
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.unreadable-${new Date(now).toISOString().replace(/[:.]/g, '-')}`, fs.constants.COPYFILE_EXCL);
}

/**
 * The next free key file number: above every number the record names and every number found here or in `retired/`, so a
 * new key never takes a name in use. A folder that cannot be listed (other than one not made yet) is a passing failure,
 * never a reason to guess (fix pass: guessing could hand out the live key's number).
 */
export function nextKeyNumber(dataDir: string, named: Array<number | null>): number {
  let max = Math.max(0, ...named.filter((n): n is number => n !== null));
  for (const dir of [path.join(dataDir, IDENTITY_DIR), path.join(dataDir, IDENTITY_DIR, 'retired')]) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw busy('The identity folder could not be listed just now.');
    }
    for (const name of names) {
      const m = KEY_FILE_RE.exec(name);
      if (m) max = Math.max(max, Number(m[2]));
    }
  }
  return max + 1;
}

/**
 * Claims a key file's name by creating it exclusively (an empty JSON object, which SecretStore reads as no usable secret)
 * before SecretStore writes the key over it. An existing file is never written over: the claim fails and nothing is done.
 */
export function claimKeyFile(dataDir: string, kind: KeyKind, n: number): void {
  const file = path.join(dataDir, keyFile(kind, n));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, '{}', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new IdentityError('A key file with the next number is already there, so nothing was written. Nothing was changed.', 'KEY_FILE_EXISTS');
    throw busy('A new key file could not be created just now.');
  }
}

/** Moves every key file the record no longer names into `retired/`. Never deletes one. */
export function retireUnnamedKeyFiles(dataDir: string, record: IdentityRecord): void {
  const dir = path.join(dataDir, IDENTITY_DIR), retired = path.join(dir, 'retired');
  const named = new Set([path.basename(keyFile('device', record.keys.device)), ...(record.keys.person !== null ? [path.basename(keyFile('person', record.keys.person))] : [])]);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!KEY_FILE_RE.test(name) || named.has(name)) continue;
    fs.mkdirSync(retired, { recursive: true });
    renameWithRetry(path.join(dir, name), path.join(retired, name));
  }
}
