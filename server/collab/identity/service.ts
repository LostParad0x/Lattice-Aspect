import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { SecretStore } from '../../lib/secret-store.js';
import { renameWithRetry } from '../../lib/durable-write.js';
import { defaultProtector, type SecretProtector } from '../../lib/dpapi.js';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import type { DeviceId, PersonId } from '../../../shared/collab/ids.js';
import { delegationBodySchema, revocationBodySchema, type SignedStatement } from '../../../shared/collab/protocol.js';
import type { RevocationState } from '../../../shared/collab/records.js';
import {
  IDENTITY_PASSPHRASE_MIN, cleanLabel, displayLabel, mixesScripts,
  type IdentityAuthoriseResult, type IdentityBlocked, type IdentityConfirm, type IdentityDevice, type IdentityDevices, type IdentityFloorPreview, type IdentityImportPreview,
  type IdentityKeyState, type IdentityLabelHint, type IdentityProfile, type IdentityReadFailure, type IdentityReadProblem, type IdentityRecoverDeviceResult,
  type IdentityRecovery, type IdentityRestoreResult, type IdentityRevokeResult, type IdentityState, type IdentityStatus, type LabelDisplay, type RetiredIdentity,
} from '../../../shared/collab/identity-api.js';
import { BACKUP_COST, decodeIdentityBackup, encodeIdentityBackup } from '../core/backup.js';
import { fromB64url, toB64url, type RandomSource } from '../core/bytes.js';
import {
  EMPTY_REVOCATION, beginRestoredIdentity, checkDelegation, createDelegation, createDeviceKey, createPersonKey, createRevocation, cryptoRandom,
  RESTORE_JUMP, deviceKeyFromMarshalled, isRevoked, marshalDeviceKey, mergeRevocation, openStatement, personKeyFromSeed, reissueAboveFloor,
  type DeviceKey, type PersonKey,
} from '../core/identity.js';
import { delegationCode, deviceCode, personFingerprint, readDelegationCode, readDeviceCode } from './codes.js';
import { IdentityError, busy } from './errors.js';
import {
  IDENTITY_BOUNDS, IDENTITY_FILE, READ_FAILURE_TABLE, claimKeyFile, classifyReadError, copyAsideDamaged, judgeIdentityFile, keyFile, lookAtKeyFile, moveAsideBlocked,
  nextKeyNumber, readIdentityRecord, retireUnnamedKeyFiles, writeIdentityRecord,
  type IdentityRecord, type IssuedEntry, type KeyKind, type ReadFailure, type RecordRead, type RevocationEntry, type Salvage,
} from './record.js';

export { IdentityError } from './errors.js';

/**
 * The identity service (Shared projects package 1D; docs/collab/ARCHITECTURE.md, decision 7). It lives in the app's
 * service process and is the only code that handles the person key and the device key.
 *
 * - Nothing happens at start. Making the service reads nothing and writes nothing; an identity exists only after the
 *   owner's deliberate create, restore or prepare (A01: a module turned on changes nothing until then).
 * - Each private key is kept with SecretStore (DPAPI for this Windows sign-in), in its own file with its own entropy
 *   label. The identity file beside them (record.ts) holds only public parts and labels.
 * - Reading a key costs a PowerShell start in SecretStore, so each key is read once and held in memory for the life of
 *   the process; lock() drops them and the next use reads them again.
 * - Every failed read of the identity file or a key file follows one table (record.ts READ_FAILURE_TABLE, third fix
 *   pass): a failure that may pass is BUSY, kept nowhere, and blocks every change, but only within its bound
 *   (IDENTITY_BLOCKED_AFTER, counted for each file); past it, a file held open (or a decrypt Windows does not answer) is
 *   `held`, which offers only looking again, and a refusal that lasts is judged by what is there (`blocked` for the
 *   identity file, `unreadable` for a key), which opens the confirmed recovery routes.
 * - Replacing an identity (fresh, restore, prepare-device, recover-device) needs `confirm` naming the person and device
 *   the page showed (and, for `blocked`, the entry), in every state but none and a device still waiting for its
 *   delegation; it is refused when they are not what is on disk now, and again at the moment of the change.
 * - Every write first reads the identity file again and compares its stamp with the read the change was based on, so a
 *   second Lattice Aspect on the same data folder never has its change written over unseen (CHANGED_ELSEWHERE).
 * - Nothing private is returned by any method a route calls, written to a log line, or put in an error, and no absolute
 *   path either: files are named relative to the data folder. The backup is the one export, and it is encrypted with a
 *   passphrase that is used once and kept nowhere. The device key reaches the engine only through engineIdentity(), when
 *   the engine asks for it to start networking.
 * - Every change runs one at a time, in order, so two requests never interleave half-made identities.
 */

export interface IdentityServiceOptions {
  dataDir: string;
  /** Tests pass a stand-in for DPAPI; the default is DPAPI on Windows and a refusal elsewhere (lib/dpapi.ts). */
  protector?: SecretProtector;
  now?: () => number;
  random?: RandomSource;
  /** Tests only: a cheaper key derivation for the backups they make. Restores read the cost from the file itself. */
  backupCost?: { logN: number; r: number; p: number };
  /** Where the service says what it did (console.warn, as the engine's supervisor). Never given anything private. */
  log?: (line: string) => void;
}

/** What the engine is handed to start networking: the device key in libp2p's protobuf form, base64url, and its delegation. */
export interface EngineIdentity {
  personId: PersonId;
  deviceId: DeviceId;
  /** Private. Sent to the engine over its IPC channel only; never logged, never returned by a route. */
  deviceKey: string;
  delegation: SignedStatement;
  /** The person's revocations known here, so the engine can judge other devices of the same person. */
  revocations: SignedStatement[];
}

export interface PublicIdentity {
  role: IdentityRecord['role'];
  personId: PersonId | null;
  deviceId: DeviceId;
  delegation: SignedStatement | null;
  profile: IdentityProfile;
}

const ENTROPY: Record<KeyKind, string> = { person: 'agentic-os-collab-person-key', device: 'agentic-os-collab-device-key' };
const LABEL: Record<KeyKind, string> = { person: 'The Shared projects person key', device: 'The Shared projects device key' };
const KEY_FILE_KIND: Record<KeyKind, 'person-key' | 'device-key'> = { person: 'person-key', device: 'device-key' };
/** Each kind of key is kept as text with its own prefix, so a key file put in the other's place is refused, never misread. */
const SECRET_PREFIX: Record<KeyKind, string> = { person: 'lattice-person-key:v1:', device: 'lattice-device-key:v1:' };

const IN_DATA = 'in Lattice Aspect\'s data folder';
const TOO_NEW = 'This identity was saved by a newer version of Lattice Aspect. Update Lattice Aspect to use it; this version changes nothing in it.';
const DAMAGED_FILE = 'The identity file in the data folder is damaged, so this device cannot tell all of the identity it had. Restore your identity from a backup, start a fresh one, or prepare this device to be authorised by your other copy of Lattice Aspect.';
const PENDING = 'Paste this device\'s code on the copy of Lattice Aspect that holds your identity, then paste the delegation code it gives back here.';
const CONFIRM_TEXT = 'This replaces the identity on this device. Shared projects you belong to know you by it and will not recognise a new one. Confirm with the person and device shown to go ahead.';
const CONFIRM_STALE = 'The identity on this device is not the one you confirmed. Look at it again and confirm the one shown now.';
const CONFIRM_STALE_AT_CHANGE = 'What is on disk changed after you confirmed (the identity file reads again, or another identity or entry is there now), so nothing was replaced. Look at it again and confirm what is shown now.';
const CHANGED_ELSEWHERE = 'The identity file was changed by something else while this change was being made (another Lattice Aspect on the same data folder, perhaps), so nothing was written. Look at it again, then try again.';
const FLOOR_STALE = 'What raising the floor would do has changed since it was shown (the floor, or the devices that would lose access). Look at it again and confirm what is shown now.';
const FLOOR_CONFIRM = 'Raising the floor leaves your other devices unauthorised until you authorise them again. Look at what it would do first, then confirm what is shown.';
const FLOOR_MET = 'This device\'s delegation is already above that floor, so there is nothing to raise. Nothing was changed.';

/**
 * The bound on a read failure that may pass (second fix pass for the identity file; third fix pass for every file): at
 * least `reads` failed reads of the same file in a row, over at least `ms`. Until then every such failure is BUSY,
 * because a program holding a file a moment is far more common than anything wrong with it; past it, the failure is
 * shown as what it is (READ_FAILURE_TABLE), so no passing state lasts for ever.
 */
export const IDENTITY_BLOCKED_AFTER = { reads: 3, ms: 3_000 } as const;

type KeyTrouble = 'unreadable' | 'missing' | 'mismatch' | 'held' | 'transient';
/**
 * One key as read. `transient`: a failure that may pass, within its bound (BUSY). `held`: past the bound, held open or
 * not answered. `lasting`: an `unreadable` judged so only past the bound, which is shown but never kept, so the first read
 * that works again shows the key.
 */
type KeyHeld<K> = { state: 'readable'; key: K } | { state: KeyTrouble; note: string; problem: IdentityReadProblem; lasting?: true };
interface Held { person: KeyHeld<PersonKey> | null; device: KeyHeld<DeviceKey> | null }
type Known = Exclude<RecordRead, { kind: 'busy' }>;

/** Whether a key's state is kept for the life of the process: a key that reads, or a verdict that does not pass by itself. */
const holdable = (k: KeyHeld<unknown> | null): boolean => k === null || k.state === 'readable' || ((k.state === 'missing' || k.state === 'mismatch' || k.state === 'unreadable') && !k.lasting);

/**
 * The protector as SecretStore uses it, noting whether its last decrypt failed only because Windows did not answer: that
 * is a passing failure, which must never be held or shown as an unreadable key. `tried` says whether SecretStore reached
 * the decrypt at all: when it did not, its read of the file failed, and the file itself is looked at (readKey).
 */
class WatchedProtector implements SecretProtector {
  transient = false;
  tried = false;
  constructor(private readonly inner: SecretProtector) {}
  get kind() { return this.inner.kind; }
  get note() { return this.inner.note; }
  protect(plain: string): Promise<string> { return this.inner.protect(plain); }
  async unprotect(cipher: string): Promise<string> {
    this.tried = true;
    try {
      const value = await this.inner.unprotect(cipher);
      this.transient = false;
      return value;
    } catch (error) {
      this.transient = (error as { transient?: boolean }).transient === true;
      throw error;
    }
  }
}

const encodePerson = (p: PersonKey): string => `${SECRET_PREFIX.person}${toB64url(p.seed)}`;
function decodePerson(text: string): PersonKey | null {
  if (!text.startsWith(SECRET_PREFIX.person)) return null;
  const seed = fromB64url(text.slice(SECRET_PREFIX.person.length));
  return seed && seed.byteLength === 32 ? personKeyFromSeed(seed) : null;
}
const encodeDevice = async (d: DeviceKey): Promise<string> => `${SECRET_PREFIX.device}${toB64url(await marshalDeviceKey(d))}`;
function decodeDevice(text: string): DeviceKey | null {
  if (!text.startsWith(SECRET_PREFIX.device)) return null;
  const bytes = fromB64url(text.slice(SECRET_PREFIX.device.length));
  if (!bytes || bytes.byteLength > 256) return null;
  try { return deviceKeyFromMarshalled(bytes); } catch { return null; }
}

/** A person's revocation state from statements they signed; statements that fail their signature or name another person are ignored. */
function revocationState(personId: PersonId | null, statements: SignedStatement[]): RevocationState {
  let state: RevocationState = EMPTY_REVOCATION;
  if (!personId) return state;
  for (const s of statements) {
    const opened = openStatement(s, revocationBodySchema);
    if (opened.ok && opened.body.personId === personId) state = mergeRevocation(state, opened.body);
  }
  return state;
}

const delegationSeq = (statement: SignedStatement | null): number => {
  if (!statement) return -1;
  const opened = openStatement(statement, delegationBodySchema);
  return opened.ok ? opened.body.seq : -1;
};

/** The highest statement sequence a record knows of, from everything the person signed that it holds. */
function highestSeq(r: IdentityRecord): number {
  let max = Math.max(r.nextSeq - 1, delegationSeq(r.delegation), ...r.issued.map((i) => i.seq), ...r.revocations.map((x) => x.seq), 0);
  for (const s of r.knownRevocations) {
    const opened = openStatement(s, revocationBodySchema);
    if (opened.ok) max = Math.max(max, opened.body.seq);
  }
  return max;
}

/**
 * The person and device an identity file names, and its retired list: from the record, or what a damaged file still gave.
 * A blocked entry gives nothing, so its confirm names no person and no device (and names the entry instead).
 */
function namedBy(read: Known): Salvage | null {
  if (read.kind === 'ok') return { personId: read.record.personId, deviceId: read.record.deviceId, retired: read.record.retired };
  if (read.kind === 'damaged') return read.salvage;
  if (read.kind === 'blocked' && read.blocked.reason !== 'folder') return { personId: null, deviceId: null, retired: [] };
  return null;
}

/** Which identity, or which entry, a read is about: compared at the moment of a change (third fix pass, item 2). */
function whoOf(read: Known): string {
  if (read.kind === 'ok') return `${read.record.role}|${read.record.personId}|${read.record.deviceId}`;
  if (read.kind === 'damaged') return `${read.salvage.personId}|${read.salvage.deviceId}`;
  if (read.kind === 'blocked') return read.blocked.entry;
  return '';
}

/**
 * The digest a floor preview hands the page and a raise needs back (second fix pass): of the person, this device, the
 * floor, this device's delegation and the exact devices that would lose access. Any of those changing in between (a
 * device authorised or revoked, another floor, a re-issue) makes the confirm stale. These are public values: the digest
 * proves only that the page showed exactly this, the approval token and the page key say who asks.
 */
function floorDigest(personId: PersonId, deviceId: DeviceId, floor: number, delegation: number, voided: DeviceId[]): string {
  const text = JSON.stringify({ personId, deviceId, floor, delegation, voided: [...voided].sort() });
  return toB64url(new Uint8Array(createHash('sha256').update(`lattice-floor-confirm/v1\n${text}`, 'utf8').digest()));
}

function sameDigest(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given, 'utf8'), b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Whether replacing what is here needs the owner's confirm: anything but nothing, a device still waiting for its
 * delegation, and the two states nothing can replace (a file held open, a folder on the way that is the problem).
 */
function confirmNeeded(read: Known): boolean {
  if (read.kind === 'none' || read.kind === 'held') return false;
  if (read.kind === 'blocked') return read.blocked.reason !== 'folder';
  return !(read.kind === 'ok' && read.record.role === 'device' && read.record.delegation === null);
}

const DEVICE_STATUS: Record<string, IdentityDevice['status']> = { revoked: 'revoked', expired: 'expired' };

const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

/** BUSY for the identity file within its bound, by its row of the table, naming the file (relative). */
function identityBusy(failure: 'held' | 'denied' | 'io', code: string): string {
  const file = `The identity file (${IDENTITY_FILE} ${IN_DATA})`;
  if (failure === 'held') return `${file} could not be read just now: another program may have it open.`;
  if (failure === 'denied') return `${file} could not be read just now: Windows refused it (${code}), which can pass once a scanner lets go of it.`;
  return `${file} could not be read just now (${code}).`;
}

const identityHeld = (code: string): string => `The identity file (${IDENTITY_FILE} ${IN_DATA}) has been held open by another program for a while (${code}). Close the program that has it open, then look again. Nothing is replaced while it is held, since it may be fine.`;

/** A folder on the way to the identity file is the problem (third fix pass, item 3): said so, and nothing is moved. */
const folderNote = (b: IdentityBlocked): string => `The folder ${b.path} ${IN_DATA} ${b.code === 'ENOTDIR' ? 'is not a folder' : `cannot be read (${b.code})`}, so this device cannot read its identity. Lattice Aspect moves nothing outside its own identity folder, since this one may hold other parts of Shared projects: fix it there, then look again.`;

/** One sentence about a key file that failed, by its row of the table and how far past the bound it is. Paths relative. */
function keyNote(kind: KeyKind, rel: string, failure: ReadFailure, code: string | null, phase: 'now' | 'held' | 'lasting' | 'verdict'): string {
  const file = `${LABEL[kind]} file (${rel} ${IN_DATA})`, why = code ? ` (${code})` : '';
  if (phase === 'now') {
    if (failure === 'unanswered') return `Windows did not answer while Lattice Aspect read ${lower(LABEL[kind])}.`;
    if (failure === 'denied') return `${file} could not be read just now: Windows refused it${why}, which can pass once a scanner lets go of it.`;
    if (failure === 'io') return `${file} could not be read just now${why}.`;
    return `${file} could not be read just now: another program may have it open.`;
  }
  if (phase === 'held') {
    if (failure === 'unanswered') return `Windows has not answered for a while when asked to read ${lower(LABEL[kind])} (${rel} ${IN_DATA}). Look again in a moment. Nothing is replaced while Windows does not answer, since the key may be fine.`;
    return `${file} has been held open by another program for a while${why}. Close the program that has it open, then look again. Nothing is replaced while it is held, since the key in it may be fine.`;
  }
  if (phase === 'lasting') {
    if (failure === 'denied') return `${file} cannot be read: Windows keeps refusing it to Lattice Aspect${why}, as when a file is restored with another account's permissions.`;
    return `${file} keeps failing to read${why}.`;
  }
  switch (failure) {
    case 'missing': return `${LABEL[kind]} is missing from the data folder (${rel}).`;
    case 'not-a-file': return `${LABEL[kind]} file's place (${rel} ${IN_DATA}) is taken by something that is not a file, so it cannot be read.`;
    case 'decrypt-refused': return `${LABEL[kind]} was saved under another Windows sign-in (as after a Windows reset) or is damaged, so this one cannot read it.`;
    case 'mismatch': return `${file} holds a different key from the one this identity names.`;
    default: return `${file} is damaged, so this device cannot read it.`;
  }
}

/** The hints beside a shown label (third fix pass, items 4 and 6), or nothing when there are none. */
function hintOf(d: LabelDisplay): IdentityLabelHint | undefined {
  if (!d.needsNewName && !d.mixedScript) return undefined;
  return { ...(d.needsNewName ? { needsNewName: true as const } : {}), ...(d.mixedScript ? { mixedScript: true as const } : {}) };
}

/** The profile as shown: the stored name cleaned for display, with its hints; the stored name itself is never changed here. */
function profileView(p: IdentityRecord['profile']): IdentityProfile {
  const d = displayLabel(p.displayName);
  return { displayName: d.value, avatar: p.avatar, ...hintOf(d) };
}

/**
 * A label as a signed statement, a delegation code or a backup carries it: at most COLLAB_LIMITS.label UTF-16 units (the
 * core's labelSchema), cut between code points so an emoji is never split. A name the routes accept may be 120 code
 * points of emoji, twice that many units, which the core's schemas would refuse with an error nobody could act on.
 */
function fitLabel(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > COLLAB_LIMITS.label) break;
    out += ch;
  }
  return out.trim() || undefined;
}

export class IdentityService {
  private rec?: Known;
  /**
   * Consecutive failed reads of each file (the identity file and each key file, by its path relative to the data folder)
   * since the first of them, for IDENTITY_BLOCKED_AFTER; cleared by any read of that file that works or decides.
   */
  private readonly failing = new Map<string, { since: number; reads: number }>();
  /** The keys read so far, each kept only while holdable (a verdict); a key missing here is read again next time. */
  private held?: { person?: KeyHeld<PersonKey> | null; device?: KeyHeld<DeviceKey> | null };
  private holding?: Promise<Held>;
  /** Bumped whenever what is held is dropped or replaced, so a read that started before does not put old keys back. */
  private epoch = 0;
  private queue: Promise<unknown> = Promise.resolve();

  /** Reads nothing and writes nothing: an identity is only ever read or made when it is asked for. */
  constructor(private readonly o: IdentityServiceOptions) {}

  // ---------------------------------------------------------------- reading

  /** What the page shows. The first call in a process reads the keys (one decrypt each); later calls answer from memory. */
  async status(): Promise<IdentityStatus> {
    this.refresh();
    const read = this.record();
    const held = await this.keys(read);
    // a key read that failed for a reason that may pass, within its bound: BUSY, naming the file
    for (const k of [held.person, held.device]) if (k && k.state === 'transient') throw busy(k.note);
    return this.view(read, held);
  }

  /** The public identity, from the identity file only (no key is read); null while nothing usable is set up. */
  publicIdentity(): PublicIdentity | null {
    const read = this.record();
    if (read.kind !== 'ok') return null;
    const r = read.record;
    return { role: r.role, personId: r.personId, deviceId: r.deviceId, delegation: r.delegation, profile: profileView(r.profile) };
  }

  /** This person's devices known here: this one, and on the installation holding the person key, every device it authorised. */
  devices(): IdentityDevices {
    const read = this.record();
    if (read.kind !== 'ok') return { role: null, personId: null, devices: [], revocationSeq: 0 };
    const r = read.record, now = this.now();
    const revocationSeq = Math.max(0, ...r.revocations.map((x) => x.seq));
    const statements = r.role === 'person' ? r.revocations.map((x) => x.statement) : r.knownRevocations;
    const state = revocationState(r.personId, statements);
    const entries: IssuedEntry[] = [];
    if (r.role === 'person') {
      const newest = new Map<DeviceId, IssuedEntry>();
      for (const e of r.issued) if ((newest.get(e.deviceId)?.seq ?? -1) < e.seq) newest.set(e.deviceId, e);
      entries.push(...newest.values());
    } else if (r.delegation) {
      const opened = openStatement(r.delegation, delegationBodySchema);
      if (opened.ok) entries.push({ deviceId: r.deviceId, seq: opened.body.seq, label: r.deviceLabel, issuedAt: opened.body.notBefore, statement: r.delegation });
    }
    const devices = entries.map((e): IdentityDevice => {
      const check = checkDelegation(e.statement, { ...(r.personId ? { personId: r.personId } : {}), deviceId: e.deviceId, now, revocation: state });
      const status = check.ok ? 'authorised' : DEVICE_STATUS[check.code] ?? 'invalid';
      const shown = displayLabel(e.label), hint = hintOf(shown);
      return { deviceId: e.deviceId, label: shown.value, ...(hint ? { labelHint: hint } : {}), thisDevice: e.deviceId === r.deviceId, status, delegationSeq: e.seq, issuedAt: e.issuedAt, revokedAt: status === 'revoked' ? this.revokedAt(r.revocations, e) : null };
    });
    devices.sort((a, b) => Number(b.thisDevice) - Number(a.thisDevice) || (a.issuedAt ?? 0) - (b.issuedAt ?? 0));
    return { role: r.role, personId: r.personId, devices, revocationSeq };
  }

  /**
   * The person's revocations issued here above a counter, oldest first, for a later package to carry to each shared
   * project (the counter is the highest sequence that project has). Each statement is signed and monotonic: a newer one
   * always has a higher sequence, and merging them in any order gives the same state (core/identity.ts mergeRevocation).
   */
  revocationsSince(counter: number): { counter: number; statements: Array<{ seq: number; statement: SignedStatement }> } {
    const read = this.record();
    const list = read.kind === 'ok' && read.record.role === 'person' ? read.record.revocations : [];
    const after = list.filter((x) => x.seq > counter).sort((a, b) => a.seq - b.seq);
    return { counter: Math.max(counter, ...list.map((x) => x.seq)), statements: after.map((x) => ({ seq: x.seq, statement: x.statement })) };
  }

  /**
   * For the engine, and only when it asks to start networking (the IPC op that carries it is described in
   * docs/collab/progress/1D.md): this device's private key and delegation. Refused unless this device's key is readable
   * and it holds a delegation. The caller sends it over the engine's IPC channel and nowhere else. `sinceRevocation` is
   * the highest revocation sequence the engine already has, so a long history never has to fit in one IPC message.
   */
  engineIdentity(sinceRevocation = 0): Promise<EngineIdentity> {
    return this.exclusive(async () => {
      const read = this.record();
      if (read.kind === 'held') throw busy(identityHeld(read.code));
      if (read.kind !== 'ok') throw new IdentityError('No identity is set up on this device.', 'NOT_SET_UP');
      const r = read.record, held = this.settled(await this.keys(read));
      if (held.device?.state !== 'readable') throw new IdentityError('This device\'s key cannot be read, so it cannot connect to anyone.', 'KEYS_UNREADABLE');
      if (!r.delegation || !r.personId) throw new IdentityError('This device is not authorised by your identity yet.', 'NOT_SET_UP');
      const revocations = r.role === 'person' ? this.revocationsSince(sinceRevocation).statements.map((x) => x.statement) : [...r.knownRevocations];
      const identity: EngineIdentity = { personId: r.personId, deviceId: r.deviceId, deviceKey: toB64url(await marshalDeviceKey(held.device.key)), delegation: r.delegation, revocations };
      this.log('The device key was handed to the engine to start networking.');
      return identity;
    });
  }

  // ---------------------------------------------------------------- holding keys

  /** Drops the keys held in memory (after any change in progress finishes). The next use reads them again, one decrypt each. */
  lock(): Promise<void> {
    return this.exclusive(async () => {
      for (const k of [this.held?.person, this.held?.device]) if (k?.state === 'readable') k.key.seed.fill(0);
      this.drop();
    });
  }

  private drop(): void {
    this.epoch += 1;
    this.held = undefined;
    this.holding = undefined;
  }

  /** Forgets the cached read and the keys that came with it (not zeroed: a change in flight may still hold them). */
  private forget(): void {
    this.rec = undefined;
    this.drop();
  }

  /**
   * Third fix pass, item 8: the cached read is checked against the file at every entry point (the state, the engine's
   * handoff, every change), so a change another Lattice Aspect on the same data folder made is seen, never written over.
   * A read failing just now says nothing and leaves the cached read as it is.
   */
  private refresh(): void {
    if (!this.rec) return;
    const now = readIdentityRecord(this.o.dataDir);
    if (now.kind === 'busy' || now.stamp === this.rec.stamp) return;
    this.forget();
  }

  /** Counts one more failed read of a file and says whether the failures have now outlasted IDENTITY_BLOCKED_AFTER. */
  private pastBound(file: string): boolean {
    const now = this.now(), f = this.failing.get(file) ?? { since: now, reads: 0 };
    f.reads += 1;
    this.failing.set(file, f);
    return f.reads >= IDENTITY_BLOCKED_AFTER.reads && now - f.since >= IDENTITY_BLOCKED_AFTER.ms;
  }

  /**
   * The identity file as read, following the table: no file, a record, a damaged or too-new file, and an entry of the
   * wrong type on the way are answered at once and (but the last) kept; a read that failed for a reason that may pass
   * is BUSY and kept nowhere until it has failed past IDENTITY_BLOCKED_AFTER; then what is there is judged
   * (judgeIdentityFile): `held`, or `blocked` (refused, or a folder on the way). Neither is kept, so the first read that
   * works again shows the identity.
   */
  private record(): Known {
    if (this.rec) return this.rec;
    const read = readIdentityRecord(this.o.dataDir);
    if (read.kind !== 'busy') {
      this.failing.delete(IDENTITY_FILE);
      if (read.kind !== 'blocked' && read.kind !== 'held') this.rec = read;
      return read;
    }
    if (!this.pastBound(IDENTITY_FILE)) throw busy(identityBusy(read.failure, read.code));
    const judged = judgeIdentityFile(this.o.dataDir, read.code);
    if (!judged) throw busy(identityBusy(read.failure, read.code));
    return judged;
  }

  /** What is held, for a change: refused while a key's read may still pass (within its bound, or held past it). */
  private settled(held: Held): Held {
    for (const k of [held.person, held.device]) if (k && (k.state === 'transient' || k.state === 'held')) throw busy(k.note);
    return held;
  }

  /** What is held now, after an install that set both keys. */
  private heldNow(): Held {
    return { person: this.held?.person ?? null, device: this.held?.device ?? null };
  }

  private keys(read: Known): Promise<Held> {
    // a file with no identity in it holds no keys; that is never held, since a blocked file may read again next time
    if (read.kind !== 'ok') return Promise.resolve({ person: null, device: null });
    const have = this.held ?? {};
    if (have.person !== undefined && have.device !== undefined) return Promise.resolve({ person: have.person, device: have.device });
    if (this.holding) return this.holding;
    const epoch = this.epoch, r = read.record;
    const run = (async (): Promise<Held> => {
      const [person, device] = await Promise.all([
        have.person !== undefined ? Promise.resolve(have.person)
          : r.keys.person !== null && r.personId ? this.readKey('person', r.keys.person, r.personId, decodePerson, (k) => k.personId) : Promise.resolve(null),
        have.device !== undefined ? Promise.resolve(have.device) : this.readKey('device', r.keys.device, r.deviceId, decodeDevice, (k) => k.deviceId),
      ]);
      return { person, device };
    })();
    this.holding = run;
    run.then((got) => {
      if (this.holding === run) this.holding = undefined;
      // a key whose read may still pass is never kept: the next use reads it again, and only it
      if (epoch === this.epoch) this.held = { ...(holdable(got.person) ? { person: got.person } : {}), ...(holdable(got.device) ? { device: got.device } : {}) };
    }, () => { if (this.holding === run) this.holding = undefined; });
    return run;
  }

  private store(kind: KeyKind, n: number): { store: SecretStore; watch: WatchedProtector } {
    const watch = new WatchedProtector(this.o.protector ?? defaultProtector(ENTROPY[kind]));
    const store = new SecretStore(this.o.dataDir, {
      file: keyFile(kind, n),
      entropy: ENTROPY[kind],
      label: LABEL[kind],
      validate: (v) => ((kind === 'person' ? decodePerson(v) : decodeDevice(v)) ? undefined : 'That is not a key of the expected kind.'),
      protector: watch,
    });
    return { store, watch };
  }

  /**
   * Reads one key and says which row of the table its failure is: a decrypt Windows did not answer (`unanswered`), one
   * it refused (`decrypt-refused`), a key of another identity (`mismatch`), or, when SecretStore failed before its
   * decrypt (it keeps only "damaged", whatever the reason: second fix pass), the file as it is now (lookAtKeyFile).
   */
  private async readKey<K>(kind: KeyKind, n: number, expected: string, decode: (text: string) => K | null, idOf: (key: K) => string): Promise<KeyHeld<K>> {
    const rel = keyFile(kind, n);
    const { store, watch } = this.store(kind, n);
    const view = await store.ready();
    let text: string | undefined;
    if (view.state !== 'none') {
      try {
        // an unreadable key fails here at once; one that failed only because Windows did not answer is tried once more
        text = await store.get();
      } catch {
        if (watch.transient) return this.keyFailed(kind, rel, 'unanswered', null);
        if (watch.tried) return this.keyFailed(kind, rel, 'decrypt-refused', null);
      }
    }
    if (!text) {
      const look = lookAtKeyFile(this.o.dataDir, kind, n);
      // a file that reads well now failed only for a moment: retried like a file held open
      return this.keyFailed(kind, rel, look.failure === 'well-formed' ? 'held' : look.failure, look.code);
    }
    const key = decode(text);
    if (!key || idOf(key) !== expected) return this.keyFailed(kind, rel, 'mismatch', null);
    this.failing.delete(rel);
    return { state: 'readable', key };
  }

  /** A key's failure as the table says: BUSY within the bound for a retried row, its after-bound state past it, else its verdict. */
  private keyFailed(kind: KeyKind, rel: string, failure: ReadFailure, code: string | null): KeyHeld<never> {
    const row = READ_FAILURE_TABLE[failure];
    const problem: IdentityReadProblem = { file: KEY_FILE_KIND[kind], path: rel, failure, code };
    if (row.retried) {
      if (!this.pastBound(rel)) return { state: 'transient', note: keyNote(kind, rel, failure, code, 'now'), problem };
      const lasting = row.afterBound === 'lasting';
      return { state: row.key.afterBound as 'held' | 'unreadable', note: keyNote(kind, rel, failure, code, lasting ? 'lasting' : 'held'), problem, ...(lasting ? { lasting: true as const } : {}) };
    }
    this.failing.delete(rel);
    return { state: row.key.atOnce as 'missing' | 'unreadable' | 'mismatch', note: keyNote(kind, rel, failure, code, 'verdict'), problem };
  }

  // ---------------------------------------------------------------- the view

  private view(read: Known, held: Held): IdentityStatus {
    const base: IdentityStatus = { state: 'none', role: null, personId: null, deviceId: null, fingerprint: null, profile: null, deviceLabel: null, keys: null, deviceCode: null, recovery: [], confirmNeeded: confirmNeeded(read), retired: [], createdAt: null, lastBackupAt: null };
    const fileProblem = (failure: IdentityReadFailure, code: string | null, at: string = IDENTITY_FILE): IdentityReadProblem[] => [{ file: 'identity', path: at, failure, code }];
    if (read.kind === 'none') return base;
    if (read.kind === 'too-new') return { ...base, state: 'unreadable', note: TOO_NEW, readOnly: TOO_NEW };
    if (read.kind === 'damaged') {
      const s = read.salvage;
      return { ...base, state: 'unreadable', personId: s.personId, deviceId: s.deviceId, fingerprint: s.personId ? personFingerprint(s.personId) : null, retired: s.retired.map((x) => ({ ...x })), note: DAMAGED_FILE, recovery: ['restore', 'fresh', 'prepare-device'], problems: fileProblem('damaged', null) };
    }
    if (read.kind === 'held') return { ...base, state: 'held', note: identityHeld(read.code), recovery: ['retry'], problems: fileProblem('held', read.code) };
    if (read.kind === 'blocked') {
      const b = read.blocked;
      if (b.reason === 'folder') return { ...base, state: 'blocked', blocked: { ...b }, note: folderNote(b), recovery: ['retry'], problems: fileProblem('folder', b.code, b.path) };
      const failure: IdentityReadFailure = b.reason === 'not-a-file' ? 'not-a-file' : classifyReadError(b.code) === 'denied' ? 'denied' : 'io';
      const what = b.reason === 'not-a-file'
        ? `Something that is not the identity file (a folder, perhaps) is in its place, ${b.path} ${IN_DATA}, so this device cannot read its identity.`
        : failure === 'denied'
          ? `Windows keeps refusing to let Lattice Aspect read the identity file, ${b.path} ${IN_DATA} (${b.code}), so this device cannot read its identity.`
          : `The identity file, ${b.path} ${IN_DATA}, keeps failing to read (${b.code}), so this device cannot read its identity.`;
      const note = `${what} Fix it there and look again, or restore your identity from a backup, start a fresh one, or prepare this device to be authorised by your other copy of Lattice Aspect; the entry in the way is moved aside, never deleted.`;
      return { ...base, state: 'blocked', blocked: { ...b }, note, recovery: ['restore', 'fresh', 'prepare-device'], problems: fileProblem(failure, b.code) };
    }
    const r = read.record;
    const keyState = (k: KeyHeld<unknown> | null): IdentityKeyState => (!k ? 'missing' : k.state === 'transient' ? 'held' : k.state);
    const p: IdentityKeyState = r.role === 'person' ? keyState(held.person) : 'not-held';
    const d: IdentityKeyState = keyState(held.device);
    const keysHere = r.role === 'person' ? [held.person, held.device] : [held.device];
    const noteOf = (...ks: Array<KeyHeld<unknown> | null>) => ks.flatMap((k) => (k && k.state !== 'readable' ? [k.note] : [])).join(' ');
    const sentence = (...parts: string[]) => parts.filter(Boolean).join(' ');
    const problems = keysHere.flatMap((k) => (k && k.state !== 'readable' ? [{ ...k.problem }] : []));
    let state: IdentityState, recovery: IdentityRecovery[] = [], note: string | undefined;
    if (p === 'held' || d === 'held') {
      // a key that may be fine is never replaced: only looking again is offered until it reads, or is judged
      state = 'held';
      recovery = ['retry'];
      note = sentence(noteOf(...keysHere.filter((k) => k && (k.state === 'held' || k.state === 'transient'))));
    } else if (r.role === 'person') {
      if (p === 'readable' && d === 'readable') state = 'ready';
      else if (p !== 'readable' && d !== 'readable') {
        state = 'unreadable';
        recovery = ['restore', 'fresh', 'prepare-device'];
        note = sentence('This device cannot read its identity keys.', noteOf(held.person, held.device), 'Restore your identity from a backup, or start a fresh one; shared projects will not recognise a fresh identity.');
      } else if (p === 'readable') {
        state = 'partial';
        recovery = ['recover-device', 'restore', 'fresh'];
        note = sentence('Your person key can be read, but this device\'s own key cannot.', noteOf(held.device), 'Make a new key for this device, restore from a backup, or start a fresh identity.');
      } else {
        state = 'partial';
        recovery = ['restore', 'fresh'];
        note = sentence('This device\'s key can be read, but your person key cannot, so this device cannot authorise devices or make a backup.', noteOf(held.person), 'Restore your identity from a backup, or start a fresh one.');
      }
    } else if (d !== 'readable') {
      state = 'unreadable';
      recovery = ['prepare-device', 'restore', 'fresh'];
      note = sentence('This device cannot read its key.', noteOf(held.device), 'Prepare this device again and authorise it from the copy of Lattice Aspect that holds your identity, or restore your identity from a backup.');
    } else if (!r.delegation) {
      state = 'pending';
      note = PENDING;
    } else state = 'ready';
    const label = displayLabel(r.deviceLabel), labelHint = hintOf(label);
    return {
      state, role: r.role, personId: r.personId, deviceId: r.deviceId, fingerprint: r.personId ? personFingerprint(r.personId) : null,
      profile: profileView(r.profile), deviceLabel: label.value, ...(labelHint ? { deviceLabelHint: labelHint } : {}), keys: { person: p, device: d }, ...(note ? { note } : {}),
      ...(problems.length ? { problems } : {}),
      deviceCode: r.role === 'device' ? deviceCode(r.deviceId) : null,
      recovery, confirmNeeded: confirmNeeded(read), retired: r.retired.map((x) => ({ ...x })), createdAt: r.createdAt, lastBackupAt: r.lastBackupAt,
    };
  }

  private revokedAt(revocations: RevocationEntry[], e: IssuedEntry): number | null {
    const times = revocations.filter((x) => x.floorSeq > e.seq || (x.devices.includes(e.deviceId) && x.seq > e.seq)).map((x) => x.issuedAt);
    return times.length ? Math.min(...times) : null;
  }

  // ---------------------------------------------------------------- changes

  /** A new person on this device: person key, device key, the device's delegation and the profile. Only when nothing is set up. */
  create(input: { displayName: string; avatar?: string | null; deviceLabel?: string }): Promise<IdentityStatus> {
    return this.exclusive(async () => {
      const read = this.writable();
      if (read.kind === 'blocked' && read.blocked.reason === 'folder') throw new IdentityError(`${folderNote(read.blocked)} Nothing was changed.`, 'BLOCKED');
      if (read.kind === 'blocked') throw new IdentityError('Something stands in the identity file\'s place on this device. To replace it, start a fresh identity, restore a backup or prepare this device, with the confirm shown.', 'ALREADY_SET_UP');
      if (read.kind !== 'none') throw new IdentityError('An identity is already set up on this device. To replace it, start a fresh identity or restore a backup.', 'ALREADY_SET_UP');
      const made = this.newPerson(input, []);
      await this.install(made.record, { person: made.person, device: made.device }, read, false);
      this.log(`An identity was set up on this device (person ${made.record.personId}, device ${made.record.deviceId}).`);
      return this.view(this.record(), this.heldNow());
    });
  }

  /**
   * A new person replaces whatever is here. The identity it replaces is kept in the retired list (public parts only), so
   * the page can say that memberships it held will not recognise the new one. Needs `confirm` (confirmReplace).
   */
  fresh(input: { displayName: string; avatar?: string | null; deviceLabel?: string; confirm?: IdentityConfirm }): Promise<IdentityStatus> {
    return this.exclusive(async () => {
      const read = this.writable();
      const confirmed = await this.confirmReplace(read, input.confirm);
      const previous = namedBy(read);
      // a fresh identity is always another person, so whoever was here is retired
      const made = this.newPerson(input, this.retire(previous, null, 'fresh'));
      await this.install(made.record, { person: made.person, device: made.device }, read, confirmed);
      this.log(`A fresh identity was set up on this device (person ${made.record.personId}${previous?.personId ? `; ${previous.personId} retired` : ''}).`);
      return this.view(this.record(), this.heldNow());
    });
  }

  /** This installation as another device of a person whose key is elsewhere: a device key only, waiting for a delegation. */
  prepareDevice(input: { displayName?: string; deviceLabel?: string; confirm?: IdentityConfirm }): Promise<IdentityStatus> {
    return this.exclusive(async () => {
      const read = this.writable();
      const confirmed = await this.confirmReplace(read, input.confirm);
      const previous = namedBy(read);
      const now = this.now(), device = createDeviceKey(this.random());
      const record: IdentityRecord = {
        version: 1, role: 'device', keys: { person: null, device: 1 }, personId: null, deviceId: device.deviceId,
        profile: { displayName: input.displayName ?? (read.kind === 'ok' ? read.record.profile.displayName : null), avatar: null }, deviceLabel: input.deviceLabel ?? null,
        createdAt: now, updatedAt: now, nextSeq: 0, delegation: null, issued: [], revocations: [], knownRevocations: [],
        retired: this.retire(previous, null, 'prepare-device'), lastBackupAt: null,
      };
      await this.install(record, { device }, read, confirmed);
      this.log(`This device was prepared to be authorised by another copy of Lattice Aspect (device ${device.deviceId}).`);
      return this.view(this.record(), this.heldNow());
    });
  }

  /**
   * Restores the person key from a backup file and makes a NEW device key with its delegation. The core's restore floor
   * (core/identity.ts beginRestoredIdentity: above every statement the person can have signed since the backup) means no
   * device used before, this device's earlier key included, is authorised by it; each is authorised again deliberately. A
   * wrong passphrase or a changed file changes nothing.
   */
  restore(input: { file: Uint8Array; passphrase: string; displayName?: string; deviceLabel?: string; confirm?: IdentityConfirm }): Promise<IdentityRestoreResult> {
    return this.exclusive(async () => {
      const read = this.writable();
      const confirmed = await this.confirmReplace(read, input.confirm);
      const opened = decodeIdentityBackup(input.file, input.passphrase);
      if (!opened.ok) throw this.backupRefusal(opened.code);
      const previous = namedBy(read), record0 = read.kind === 'ok' ? read.record : null;
      const same = previous?.personId === opened.person.personId, carry = same && record0 ? record0 : null;
      const now = this.now(), device = createDeviceKey(this.random());
      const knownSeq = Math.max(opened.seq, carry ? highestSeq(carry) : 0);
      const signedLabel = fitLabel(input.deviceLabel);
      const begun = beginRestoredIdentity(opened.person, { knownSeq, device: device.deviceId, now, ...(signedLabel ? { label: signedLabel } : {}) });
      // the sequences are the core's: read them from the statements it signed, never worked out again here
      const revocationBody = openStatement(begun.revocation, revocationBodySchema), delegationBody = openStatement(begun.delegation, delegationBodySchema);
      if (!revocationBody.ok || !delegationBody.ok) throw new Error('the restore statements did not open');
      const carried = carry ? this.carriedStatements(carry) : { issued: [], revocations: [] };
      const backupLabel = opened.label ? cleanLabel(opened.label) : null;
      const record: IdentityRecord = {
        version: 1, role: 'person', keys: { person: 1, device: 1 }, personId: opened.person.personId, deviceId: device.deviceId,
        profile: { displayName: input.displayName ?? carry?.profile.displayName ?? (backupLabel?.ok ? backupLabel.value : null), avatar: carry?.profile.avatar ?? null },
        deviceLabel: input.deviceLabel ?? null, createdAt: carry?.createdAt ?? now, updatedAt: now, nextSeq: begun.nextSeq, delegation: begun.delegation,
        issued: [...carried.issued, { deviceId: device.deviceId, seq: delegationBody.body.seq, label: input.deviceLabel ?? null, issuedAt: now, statement: begun.delegation }],
        revocations: [...carried.revocations, { seq: revocationBody.body.seq, floorSeq: revocationBody.body.floorSeq, devices: [], issuedAt: now, statement: begun.revocation }],
        knownRevocations: [], retired: this.retire(previous, opened.person.personId, 'restore'), lastBackupAt: carry?.lastBackupAt ?? null,
      };
      this.withinBounds(record);
      await this.install(record, { person: opened.person, device }, read, confirmed);
      const previousDeviceId = previous?.deviceId ?? null;
      const message = same
        ? 'Your identity is restored on this device with a new device key. The restore authorises no device you used before, this device\'s earlier key included: authorise each one again from here if you still use it.'
        : `The identity from the backup is now on this device with a new device key. The restore authorises no other device: authorise each one again from here.${previous?.personId ? ' The identity this device had before is kept in the retired list; shared projects it belonged to will not recognise the restored one.' : ''}`;
      this.log(`An identity was restored from a backup (person ${record.personId}, new device ${record.deviceId}${previousDeviceId ? `; earlier device ${previousDeviceId} not authorised` : ''}).`);
      return { status: this.view(this.record(), this.heldNow()), restored: { personId: opened.person.personId, samePerson: same, previousDeviceId, previousDeviceAuthorised: false, message } };
    });
  }

  /** For `partial` with a readable person key: a new key for this device, the old one revoked, the new one delegated. Needs confirm. */
  recoverDevice(input: { deviceLabel?: string; confirm?: IdentityConfirm }): Promise<IdentityRecoverDeviceResult> {
    return this.exclusive(async () => {
      const read = this.writable();
      const confirmed = await this.confirmReplace(read, input.confirm);
      const held = this.settled(await this.keys(read));
      if (read.kind !== 'ok' || read.record.role !== 'person' || held.person?.state !== 'readable' || held.device?.state === 'readable') throw new IdentityError('A new device key is made only when your person key can be read here and this device\'s key cannot.', 'NOT_RECOVERABLE');
      const previous = read.record, person = held.person.key, now = this.now(), device = createDeviceKey(this.random());
      const seq = previous.nextSeq, floorSeq = revocationState(previous.personId, previous.revocations.map((x) => x.statement)).floorSeq;
      const revocation = createRevocation(person, { seq, floorSeq, devices: [previous.deviceId] });
      // the stored label stays exactly as it was unless a new one is given; the signed statement carries it as shown
      const stored = input.deviceLabel ?? previous.deviceLabel;
      const signed = fitLabel(input.deviceLabel ?? displayLabel(previous.deviceLabel).value);
      const delegation = createDelegation(person, { deviceId: device.deviceId, seq: seq + 1, notBefore: now, ...(signed ? { label: signed } : {}) });
      const record: IdentityRecord = {
        ...previous, keys: { ...previous.keys }, deviceId: device.deviceId, deviceLabel: stored, updatedAt: now, nextSeq: seq + 2, delegation,
        issued: [...previous.issued, { deviceId: device.deviceId, seq: seq + 1, label: stored, issuedAt: now, statement: delegation }],
        revocations: [...previous.revocations, { seq, floorSeq, devices: [previous.deviceId], issuedAt: now, statement: revocation }],
      };
      this.withinBounds(record);
      await this.install(record, { device }, read, confirmed, held.person);
      this.log(`This device has a new key (device ${device.deviceId}); its earlier key ${previous.deviceId} was revoked.`);
      return { status: this.view(this.record(), this.heldNow()), previousDeviceId: previous.deviceId, message: 'This device has a new key, authorised by your person key. Its earlier key is revoked.' };
    });
  }

  /** The labels: display name, avatar reference and this device's label. Never used for authorisation. */
  profile(input: { displayName?: string; avatar?: string | null; deviceLabel?: string }): Promise<IdentityStatus> {
    return this.exclusive(async () => {
      const read = this.writable();
      if (read.kind !== 'ok') throw new IdentityError('No identity is set up on this device.', 'NOT_SET_UP');
      // the keys are read first, so a passing failure refuses the change before anything is written
      const held = this.settled(await this.keys(read));
      const r = read.record;
      this.commit({ ...r, profile: { displayName: input.displayName ?? r.profile.displayName, avatar: input.avatar !== undefined ? input.avatar : r.profile.avatar }, deviceLabel: input.deviceLabel ?? r.deviceLabel, updatedAt: this.now() }, read);
      return this.view(this.record(), held);
    });
  }

  /** The encrypted backup of the person key (and nothing else). The passphrase is used for this file and kept nowhere. */
  backup(passphrase: string): Promise<{ bytes: Uint8Array; fileName: string }> {
    return this.exclusive(async () => {
      const { read, record, person } = await this.personHeld('make a backup');
      if (typeof passphrase !== 'string' || passphrase.length < IDENTITY_PASSPHRASE_MIN) throw new IdentityError(`A backup passphrase is at least ${IDENTITY_PASSPHRASE_MIN} characters.`, 'BAD_REQUEST');
      const label = fitLabel(displayLabel(record.profile.displayName).value);
      const bytes = encodeIdentityBackup({ person, seq: Math.max(0, highestSeq(record)), ...(label ? { label } : {}) }, passphrase, this.random(), this.o.backupCost ?? BACKUP_COST);
      const now = this.now();
      this.commit({ ...record, lastBackupAt: now, updatedAt: now }, read);
      this.log('An identity backup was made.');
      return { bytes, fileName: `lattice-aspect-identity-${new Date(now).toISOString().slice(0, 10)}.lattice-identity` };
    });
  }

  /** Authorises another installation's device by its pasted code, and returns the delegation code to paste there. */
  authorise(input: { code: string; label?: string }): Promise<IdentityAuthoriseResult> {
    return this.exclusive(async () => {
      const { read, record, person } = await this.personHeld('authorise devices');
      const code = readDeviceCode(input.code);
      if (!code.ok) throw new IdentityError(code.detail, 'BAD_CODE');
      if (code.deviceId === record.deviceId) throw new IdentityError('That is this device\'s own code. Paste the code the other copy of Lattice Aspect shows.', 'OWN_DEVICE');
      const authorised = this.devices().devices.filter((d) => d.status === 'authorised' && d.deviceId !== code.deviceId).length;
      if (authorised >= COLLAB_LIMITS.devicesPerPerson) throw new IdentityError(`An identity can have at most ${COLLAB_LIMITS.devicesPerPerson} devices at once. Revoke one you no longer use first.`, 'TOO_MANY_DEVICES');
      const now = this.now(), seq = record.nextSeq, signed = fitLabel(input.label);
      const delegation = createDelegation(person, { deviceId: code.deviceId, seq, notBefore: now, ...(signed ? { label: signed } : {}) });
      const next: IdentityRecord = { ...record, nextSeq: seq + 1, updatedAt: now, issued: [...record.issued, { deviceId: code.deviceId, seq, label: input.label ?? null, issuedAt: now, statement: delegation }] };
      this.withinBounds(next);
      this.commit(next, read);
      const relevant = record.revocations.filter((x) => x.floorSeq > 0 || x.devices.includes(code.deviceId)).map((x) => x.statement);
      const devices = this.devices();
      this.log(`Device ${code.deviceId} was authorised for this identity.`);
      return { device: devices.devices.find((d) => d.deviceId === code.deviceId)!, delegationCode: delegationCode({ delegation, revocations: relevant, displayName: fitLabel(displayLabel(record.profile.displayName).value) ?? null }), devices };
    });
  }

  /**
   * Step one of an import (fix pass): who issued a delegation code, with that person's comparison code, before anything is
   * kept. Every check the import makes is made here too, so a code that would be refused is refused now.
   */
  previewDelegation(input: { code: string }): Promise<IdentityImportPreview> {
    return this.exclusive(async () => {
      const checked = await this.checkImport(input.code);
      const offered = checked.offeredName ? cleanLabel(checked.offeredName) : null;
      const offeredName = offered?.ok ? offered.value : null;
      return {
        personId: checked.body.personId, fingerprint: personFingerprint(checked.body.personId), deviceId: checked.body.deviceId, delegationSeq: checked.body.seq, offeredName,
        ...(offeredName && mixesScripts(offeredName) ? { offeredNameHint: { mixedScript: true as const } } : {}),
      };
    });
  }

  /**
   * Step two: imports a delegation issued for this device, only when it is from the person the owner accepted in the
   * preview (`personId`). Refused when it is for another device, from another person than expected or than this device
   * already belongs to, not signed by the person it names, revoked, or not newer than the delegation held now (a replayed
   * older one). The display name beside the code is unsigned and is never taken into this device's profile.
   */
  importDelegation(input: { code: string; personId: PersonId }): Promise<IdentityStatus> {
    return this.exclusive(async () => {
      const checked = await this.checkImport(input.code);
      const { read, record: r, body, known, held } = checked;
      if (body.personId !== input.personId) throw new IdentityError('That delegation is from another person than the one you accepted. Nothing was changed.', 'WRONG_PERSON');
      const seen = new Set<string>(), knownRevocations: SignedStatement[] = [];
      for (const s of known) if (!seen.has(s.body)) { seen.add(s.body); knownRevocations.push(s); }
      this.commit({ ...r, personId: body.personId, delegation: checked.delegation, knownRevocations: knownRevocations.slice(-IDENTITY_BOUNDS.knownRevocations), updatedAt: this.now() }, read);
      this.log(`This device imported a delegation from person ${body.personId}.`);
      return this.view(this.record(), held);
    });
  }

  /** Revokes another device of this person with a signed revocation, kept here; projects learn of it through revocationsSince. */
  revoke(input: { deviceId: DeviceId }): Promise<IdentityRevokeResult> {
    return this.exclusive(async () => {
      const { read, record, person } = await this.personHeld('revoke devices');
      if (input.deviceId === record.deviceId) throw new IdentityError('This device cannot revoke itself. To stop using this identity here, start a fresh identity instead.', 'OWN_DEVICE');
      let newest: IssuedEntry | undefined;
      for (const e of record.issued) if (e.deviceId === input.deviceId && (!newest || e.seq > newest.seq)) newest = e;
      if (!newest) throw new IdentityError('This identity never authorised that device.', 'UNKNOWN_DEVICE');
      const state = revocationState(record.personId, record.revocations.map((x) => x.statement));
      if (isRevoked(state, input.deviceId, newest.seq)) throw new IdentityError('That device is already revoked.', 'ALREADY_REVOKED');
      const now = this.now(), seq = record.nextSeq;
      const statement = createRevocation(person, { seq, floorSeq: state.floorSeq, devices: [input.deviceId] });
      const next: IdentityRecord = { ...record, nextSeq: seq + 1, updatedAt: now, revocations: [...record.revocations, { seq, floorSeq: state.floorSeq, devices: [input.deviceId], issuedAt: now, statement }] };
      this.withinBounds(next);
      this.commit(next, read);
      this.log(`Device ${input.deviceId} was revoked (revocation ${seq}).`);
      return { revoked: input.deviceId, revocationSeq: seq, devices: this.devices() };
    });
  }

  /**
   * The floor a host relies on, from the person-signed revocation statement its `floor-too-low` carried (package 2D's fix
   * pass): it must be this person's own signature, and no further above everything this record knows (or now, since a
   * restore's floor is near the current time in milliseconds) than twice the restore jump. Anything else is refused and
   * changes nothing: a number a host merely names never moves the person's floor.
   */
  private verifiedFloor(record: IdentityRecord, statement: SignedStatement): number {
    const opened = openStatement(statement, revocationBodySchema);
    if (!opened.ok || opened.body.personId !== record.personId) throw new IdentityError('That floor is not signed by your identity, so nothing was changed.', 'BAD_REQUEST');
    const floor = opened.body.floorSeq;
    if (!Number.isSafeInteger(floor) || floor <= 0) throw new IdentityError('That statement raises no floor, so nothing was changed.', 'BAD_REQUEST');
    if (floor > Math.max(highestSeq(record), this.now()) + 2 * RESTORE_JUMP) throw new IdentityError('That floor is far beyond anything your identity has signed, so nothing was changed.', 'BAD_REQUEST');
    return floor;
  }

  /**
   * What a re-issue above a verified floor would do (second fix pass). A floor at or below this device's delegation is
   * already met (`satisfied`): the host's replica refuses to believe such a floor too, and a raise would only burn another
   * 2^32 of the person's sequence. Otherwise every other device of this person authorised now loses access, since the
   * re-issue lands above everything this record knows; the digest names exactly that floor and those devices.
   */
  private floorPlan(record: IdentityRecord, statement: SignedStatement) {
    const floor = this.verifiedFloor(record, statement), delegation = delegationSeq(record.delegation);
    const satisfied = floor <= delegation;
    const voided = satisfied ? [] : this.devices().devices.filter((d) => d.status === 'authorised' && !d.thisDevice).map((d) => ({ deviceId: d.deviceId, label: d.label }));
    const digest = floorDigest(record.personId!, record.deviceId, floor, delegation, voided.map((d) => d.deviceId));
    return { floor, delegation, satisfied, voided, digest };
  }

  /**
   * Step one of answering a host's `floor-too-low`, changing nothing: the verified floor, whether this device already
   * meets it, the devices of this person a re-issue above it would leave unauthorised (by id and label), and the confirm
   * `raiseFloor` needs back. The page shows this before the person confirms.
   */
  checkFloor(statement: SignedStatement): Promise<IdentityFloorPreview> {
    return this.exclusive(async () => {
      const { record } = await this.personHeld('raise its revocation floor');
      const plan = this.floorPlan(record, statement);
      const personId = record.personId!, deviceId = record.deviceId;
      return {
        floor: plan.floor, satisfied: plan.satisfied, personId, deviceId, delegationSeq: plan.delegation,
        devicesVoided: plan.voided.map((d) => d.deviceId), voided: plan.voided, confirm: plan.satisfied ? null : { personId, deviceId, digest: plan.digest },
      };
    });
  }

  /**
   * For a project host that knows a higher revocation floor for this person than this identity issued (it refuses this
   * device with a coded `floor-too-low`, after the person's key was restored somewhere): with the person's confirmation,
   * the person-key holder re-issues the floor and this device's delegation above the floor in the person-SIGNED statement
   * the host gave, verified here (`verifiedFloor`), with the core's `reissueAboveFloor`. It re-issues above the higher of
   * that floor and every statement this record knows, so the person's sequences only ever rise; the statements are
   * recorded with the sequences read back from them, as restore() does. The new floor voids every other device of this
   * person below it: each is authorised again deliberately, as after a restore. The engine then gets the new delegation
   * (`publicIdentity().delegation`, or the next `engineIdentity()`) and the floor revocation (`revocationsSince`).
   *
   * Second fix pass: `confirm` is checkFloor's, digest included, refused once the floor or the devices that lose access
   * changed; a floor this device already meets is refused ALREADY_ABOVE and changes nothing (so the same statement cannot
   * be replayed to raise again and again); and a raise takes no new place in the identity file, since this device's
   * delegation replaces its earlier ones in `issued` and the floor revocations below the new floor fold into it.
   */
  raiseFloor(input: { statement: SignedStatement; confirm?: IdentityConfirm & { digest?: string } }): Promise<IdentityStatus> {
    return this.exclusive(async () => {
      const { read, record, person } = await this.personHeld('raise its revocation floor');
      const plan = this.floorPlan(record, input.statement);
      if (plan.satisfied) throw new IdentityError(FLOOR_MET, 'ALREADY_ABOVE');
      if (!input.confirm) throw new IdentityError(FLOOR_CONFIRM, 'CONFIRM_REQUIRED');
      if (input.confirm.personId !== record.personId || input.confirm.deviceId !== record.deviceId) throw new IdentityError(CONFIRM_STALE, 'CONFIRM_REQUIRED');
      if (!sameDigest(input.confirm.digest, plan.digest)) throw new IdentityError(input.confirm.digest === undefined ? FLOOR_CONFIRM : FLOOR_STALE, 'CONFIRM_REQUIRED');
      const floor = plan.floor, held = this.settled(await this.keys(read));
      const now = this.now(), signed = fitLabel(displayLabel(record.deviceLabel).value);
      let issued: ReturnType<typeof reissueAboveFloor>;
      try { issued = reissueAboveFloor(person, { knownFloor: Math.max(floor, highestSeq(record)), device: record.deviceId, now, ...(signed ? { label: signed } : {}) }); }
      catch { throw new IdentityError('This identity has no room left above that floor. Nothing was changed.', 'BAD_REQUEST'); }
      // the sequences are the core's: read back from the statements it signed, never worked out again here
      const revocationBody = openStatement(issued.revocation, revocationBodySchema), delegationBody = openStatement(issued.delegation, delegationBodySchema);
      if (!revocationBody.ok || !delegationBody.ok) throw new Error('the re-issued statements did not open');
      const newFloor = revocationBody.body.floorSeq;
      const next: IdentityRecord = {
        ...record, nextSeq: Math.max(record.nextSeq, issued.nextSeq), updatedAt: now, delegation: issued.delegation,
        // this device's new delegation replaces its earlier ones (the devices list shows only the newest of each device);
        // its label is the stored one, kept as it was
        issued: [...record.issued.filter((e) => e.deviceId !== record.deviceId), { deviceId: record.deviceId, seq: delegationBody.body.seq, label: record.deviceLabel, issuedAt: now, statement: issued.delegation }],
        // a revocation that only set a floor at or below the new one says nothing the new one does not, so it is folded
        // into it; a revocation naming devices stays, since it dates when the person revoked each one
        revocations: [
          ...record.revocations.filter((x) => !(x.devices.length === 0 && x.floorSeq <= newFloor && x.seq < newFloor)),
          { seq: revocationBody.body.seq, floorSeq: newFloor, devices: [], issuedAt: now, statement: issued.revocation },
        ],
      };
      this.withinBounds(next);
      this.commit(next, read);
      this.log(`The revocation floor was raised to ${revocationBody.body.floorSeq} and this device re-delegated (delegation ${delegationBody.body.seq}).`);
      return this.view(this.record(), held);
    });
  }

  // ---------------------------------------------------------------- helpers for changes

  /** One change at a time, each starting from the identity file as it is now (refresh), its file errors named relatively. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const step = async (): Promise<T> => {
      try {
        this.refresh();
        return await fn();
      } catch (error) {
        throw this.relativeError(error);
      }
    };
    const run = this.queue.then(step, step);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Third fix pass, item 5: a file system error leaving the service names its file relative to the data folder, never by
   * its absolute path (the reply can go through the remote door). A held file is a passing failure, answered BUSY.
   */
  private relativeError(error: unknown): unknown {
    if (error instanceof IdentityError || !(error instanceof Error)) return error;
    const e = error as NodeJS.ErrnoException;
    if (typeof e.path !== 'string') return error;
    const rel = path.relative(this.o.dataDir, e.path).split(path.sep).join('/');
    const code = e.code ?? 'EIO';
    const sentence = `Lattice Aspect could not ${e.syscall ?? 'use'} ${rel} ${IN_DATA} (${code}).`;
    if (classifyReadError(code) === 'held') return busy(sentence);
    return Object.assign(new Error(`${sentence} Nothing was changed.`), { code });
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private random(): RandomSource {
    return this.o.random ?? cryptoRandom;
  }

  private log(line: string): void {
    (this.o.log ?? ((l: string) => console.warn(l)))(`[collab] ${line}`);
  }

  /** The record as read, refusing a file a newer version wrote (it is never changed here) and one held open past its bound. */
  private writable(): Known {
    const read = this.record();
    if (read.kind === 'too-new') throw new IdentityError(TOO_NEW, 'READ_ONLY');
    if (read.kind === 'held') throw busy(identityHeld(read.code));
    return read;
  }

  /**
   * The owner's confirm for replacing what is here (fix pass): needed unless nothing is set up or this is a device still
   * waiting for its delegation; it must name the person and device on disk now (for a damaged file, what could be read of
   * it; for a blocked entry, that entry: third fix pass). The keys are read first, so a passing failure refuses the change
   * instead of passing for a lost key. Says whether a confirm was needed (and given), for the check at the change itself.
   */
  private async confirmReplace(read: Known, confirm: IdentityConfirm | undefined): Promise<boolean> {
    if (read.kind === 'blocked' && read.blocked.reason === 'folder') throw new IdentityError(`${folderNote(read.blocked)} Nothing was changed.`, 'BLOCKED');
    if (read.kind === 'ok') this.settled(await this.keys(read));
    if (!confirmNeeded(read)) return false;
    if (!confirm) throw new IdentityError(CONFIRM_TEXT, 'CONFIRM_REQUIRED');
    const named = namedBy(read);
    if (!named || confirm.personId !== named.personId || confirm.deviceId !== named.deviceId) throw new IdentityError(CONFIRM_STALE, 'CONFIRM_REQUIRED');
    // a blocked entry is replaced only with a confirm naming that very entry, and a confirm naming an entry only replaces it
    const entry = read.kind === 'blocked' ? read.blocked.entry : undefined;
    if (confirm.blocked !== entry) throw new IdentityError(entry !== undefined && confirm.blocked === undefined ? CONFIRM_TEXT : CONFIRM_STALE, 'CONFIRM_REQUIRED');
    return true;
  }

  private async personHeld(what: string): Promise<{ read: Known; record: IdentityRecord; person: PersonKey }> {
    const read = this.writable();
    if (read.kind !== 'ok') throw new IdentityError('No identity is set up on this device.', 'NOT_SET_UP');
    if (read.record.role !== 'person') throw new IdentityError(`This device does not hold your person key, so it cannot ${what}. Do that on the copy of Lattice Aspect that holds it.`, 'NO_PERSON_KEY');
    const held = this.settled(await this.keys(read));
    if (held.person?.state !== 'readable') throw new IdentityError(`Your person key cannot be read on this device, so it cannot ${what}. Restore your identity from a backup first.`, 'KEYS_UNREADABLE');
    return { read, record: read.record, person: held.person.key };
  }

  /** Every check an import makes, for the preview and the import alike. */
  private async checkImport(text: string) {
    const read = this.writable();
    if (read.kind !== 'ok') throw new IdentityError('Prepare this device first: it needs its own key before it can be authorised.', 'NOT_SET_UP');
    const r = read.record;
    if (r.role !== 'device') throw new IdentityError('This copy of Lattice Aspect holds your person key and authorises itself. A delegation code is imported on a copy of Lattice Aspect prepared as a device.', 'NOT_A_DEVICE');
    const held = this.settled(await this.keys(read));
    if (held.device?.state !== 'readable') throw new IdentityError('This device\'s key cannot be read. Prepare this device again first.', 'KEYS_UNREADABLE');
    const code = readDelegationCode(text);
    if (!code.ok) throw new IdentityError(code.detail, 'BAD_CODE');
    const opened = openStatement(code.content.delegation, delegationBodySchema);
    if (!opened.ok) throw new IdentityError('That delegation is not signed by the person it names, so it authorises nothing.', 'DELEGATION_INVALID');
    const body = opened.body;
    if (body.deviceId !== r.deviceId) throw new IdentityError('That delegation is for another device, not this one.', 'WRONG_DEVICE');
    if (r.personId && body.personId !== r.personId) throw new IdentityError('That delegation is from another person than the one this device belongs to.', 'WRONG_PERSON');
    // a replayed delegation is answered as such first: whatever else is true of it, this device holds a newer one
    if (body.seq <= delegationSeq(r.delegation)) throw new IdentityError('That delegation is not newer than the one this device holds, so it is not used.', 'STALE_DELEGATION');
    const known = [...r.knownRevocations, ...code.content.revocations.filter((s) => { const o = openStatement(s, revocationBodySchema); return o.ok && o.body.personId === body.personId; })];
    const check = checkDelegation(code.content.delegation, { personId: body.personId, deviceId: r.deviceId, now: this.now(), revocation: revocationState(body.personId, known) });
    if (!check.ok) throw check.code === 'revoked' ? new IdentityError('That delegation was revoked by the person who issued it.', 'DELEGATION_REVOKED') : new IdentityError(check.detail, 'DELEGATION_INVALID');
    return { read, record: r, held, body, known, delegation: code.content.delegation, offeredName: code.content.displayName ?? null };
  }

  private backupRefusal(code: 'malformed' | 'unsupported' | 'wrong-passphrase' | 'tampered' | 'inconsistent'): IdentityError {
    switch (code) {
      case 'wrong-passphrase': return new IdentityError('The passphrase is wrong, or the backup file was changed. Nothing was changed here.', 'WRONG_PASSPHRASE');
      case 'tampered': return new IdentityError('The backup file was changed or damaged after it was made. Nothing was changed here.', 'BACKUP_DAMAGED');
      case 'unsupported': return new IdentityError('This backup was made by a newer version of Lattice Aspect. Update Lattice Aspect to restore it.', 'BACKUP_TOO_NEW');
      case 'inconsistent': return new IdentityError('The backup decrypted, but the key in it does not match the identity it names. Nothing was changed here.', 'BACKUP_INCONSISTENT');
      default: return new IdentityError('That file is not a Lattice Aspect identity backup.', 'NOT_A_BACKUP');
    }
  }

  private newPerson(input: { displayName: string; avatar?: string | null; deviceLabel?: string }, retired: RetiredIdentity[]): { record: IdentityRecord; person: PersonKey; device: DeviceKey } {
    const now = this.now(), person = createPersonKey(this.random()), device = createDeviceKey(this.random());
    const signed = fitLabel(input.deviceLabel);
    const delegation = createDelegation(person, { deviceId: device.deviceId, seq: 1, notBefore: now, ...(signed ? { label: signed } : {}) });
    const record: IdentityRecord = {
      version: 1, role: 'person', keys: { person: 1, device: 1 }, personId: person.personId, deviceId: device.deviceId,
      profile: { displayName: input.displayName, avatar: input.avatar ?? null }, deviceLabel: input.deviceLabel ?? null,
      createdAt: now, updatedAt: now, nextSeq: 2, delegation,
      issued: [{ deviceId: device.deviceId, seq: 1, label: input.deviceLabel ?? null, issuedAt: now, statement: delegation }],
      revocations: [], knownRevocations: [], retired, lastBackupAt: null,
    };
    return { record, person, device };
  }

  /**
   * The retired list after this identity is replaced: the person it named joins it unless the replacement is the same
   * person (a restore of their own backup). It is written in the same identity file that makes the change, before any key
   * file is moved, and a damaged file's person is retired too, from what could be read of it.
   */
  private retire(previous: Salvage | null, nextPersonId: PersonId | null, reason: RetiredIdentity['reason']): RetiredIdentity[] {
    const kept = previous?.retired ?? [];
    if (!previous?.personId || previous.personId === nextPersonId) return kept;
    return [...kept, { personId: previous.personId, deviceId: previous.deviceId, retiredAt: this.now(), reason }].slice(-IDENTITY_BOUNDS.retired);
  }

  /** What a restore of the same person keeps: every statement it signed, so the devices list shows the old devices as revoked. */
  private carriedStatements(previous: IdentityRecord): { issued: IssuedEntry[]; revocations: RevocationEntry[] } {
    const revocations = [...previous.revocations];
    const have = new Set(revocations.map((x) => x.statement.body));
    for (const s of previous.knownRevocations) {
      const opened = openStatement(s, revocationBodySchema);
      if (opened.ok && !have.has(s.body)) revocations.push({ seq: opened.body.seq, floorSeq: opened.body.floorSeq, devices: opened.body.devices, issuedAt: this.now(), statement: s });
    }
    const issued = [...previous.issued];
    if (previous.role === 'device' && previous.delegation) {
      const opened = openStatement(previous.delegation, delegationBodySchema);
      if (opened.ok) issued.push({ deviceId: previous.deviceId, seq: opened.body.seq, label: previous.deviceLabel, issuedAt: opened.body.notBefore, statement: previous.delegation });
    }
    return { issued, revocations };
  }

  private withinBounds(r: IdentityRecord): void {
    if (r.issued.length > IDENTITY_BOUNDS.issued || r.revocations.length > IDENTITY_BOUNDS.revocations) throw new IdentityError(`This identity has issued the most statements one installation keeps (${IDENTITY_BOUNDS.issued} delegations, ${IDENTITY_BOUNDS.revocations} revocations). Start a fresh identity to go on.`, 'TOO_MANY_DEVICES');
  }

  /**
   * The identity file read again just before a write (third fix pass, items 2 and 8), which must still be what the change
   * was based on. Another identity there now, or a blocked entry that reads again or is another entry, is CONFIRM_STALE
   * when the person confirmed what was there (CHANGED_ELSEWHERE when nothing needed confirming); the same identity with
   * other bytes (a change another Lattice Aspect on this data folder wrote) is CHANGED_ELSEWHERE. Either way nothing is
   * written, and the cached read and keys are dropped so the next look reads the file as it is. A read failing just now
   * is BUSY, except for a confirmed blocker, which is judged again as it is now and compared by which entry it is.
   */
  private assertUnchanged(basis: Known, confirmed: boolean): Known {
    let now: Known;
    const read = readIdentityRecord(this.o.dataDir);
    if (read.kind !== 'busy') now = read;
    else {
      const judged = basis.kind === 'blocked' ? judgeIdentityFile(this.o.dataDir, read.code) : null;
      if (judged?.kind !== 'blocked') throw busy(identityBusy(read.failure, read.code));
      now = judged;
    }
    if (now.kind !== basis.kind || whoOf(now) !== whoOf(basis)) {
      this.forget();
      throw confirmed ? new IdentityError(CONFIRM_STALE_AT_CHANGE, 'CONFIRM_STALE') : new IdentityError(CHANGED_ELSEWHERE, 'CHANGED_ELSEWHERE');
    }
    if (now.stamp !== basis.stamp) {
      this.forget();
      throw new IdentityError(CHANGED_ELSEWHERE, 'CHANGED_ELSEWHERE');
    }
    return now;
  }

  /** Writes a changed public record (no key changes), once the file is checked to be the one the change was based on. */
  private commit(record: IdentityRecord, basis: Known): void {
    this.assertUnchanged(basis, false);
    const stamp = writeIdentityRecord(this.o.dataDir, record);
    this.rec = { kind: 'ok', record, stamp };
  }

  /**
   * Writes new keys into new numbered files (each name claimed exclusively first, so no key file is ever written over),
   * then the identity file that names them and records any retired identity, then moves files no longer named into
   * retired/. If anything fails before the identity file is written, the files this call created are removed and the
   * identity that was here stays exactly as it was. The keys just written were read back by SecretStore, so they are held.
   *
   * Third fix pass (item 2): `basis` is the read the change was confirmed against, never a new read. What is on disk must
   * still be that, before anything is made and again just before the identity file is written (assertUnchanged), so a
   * blocked file that reads again, or another identity, is never replaced unconfirmed and unretired. What is replaced is
   * always retired in the new record (a readable or damaged identity, the damaged file also copied aside) or moved aside
   * (a blocker, only ever the identity file's own place), and moved back if the replacement then fails.
   */
  private async install(record: IdentityRecord, fresh: { person?: PersonKey; device?: DeviceKey }, basis: Known, confirmed: boolean, keepPerson?: KeyHeld<PersonKey> | null): Promise<void> {
    const current = this.assertUnchanged(basis, confirmed);
    const named = current.kind === 'ok' ? [current.record.keys.person, current.record.keys.device] : [];
    const written: SecretStore[] = [];
    let aside: { from: string; to: string } | null = null;
    let stamp: string;
    try {
      let n = nextKeyNumber(this.o.dataDir, named);
      for (const kind of ['person', 'device'] as const) {
        const key = fresh[kind];
        if (!key) continue;
        claimKeyFile(this.o.dataDir, kind, n);
        const { store } = this.store(kind, n);
        written.push(store);
        record.keys[kind] = n++;
        await store.save(kind === 'person' ? encodePerson(key as PersonKey) : await encodeDevice(key as DeviceKey));
      }
      // checked again at the moment of the change: saving the keys took a while, and another process may have written
      this.assertUnchanged(basis, confirmed);
      if (current.kind === 'blocked') {
        const from = current.blocked.path;
        try {
          aside = { from, to: moveAsideBlocked(this.o.dataDir, current.blocked, this.now()) };
        } catch (error) {
          if (error instanceof IdentityError) throw error;
          throw new IdentityError(`Lattice Aspect could not move the entry at ${from} ${IN_DATA} aside (${(error as NodeJS.ErrnoException).code ?? 'error'}), so nothing was changed. Move it yourself, then look again.`, 'BLOCKED');
        }
        this.log(`The entry in the identity file's place was moved aside to ${aside.to} ${IN_DATA}.`);
      }
      if (current.kind === 'damaged') copyAsideDamaged(this.o.dataDir, this.now());
      stamp = writeIdentityRecord(this.o.dataDir, record);
    } catch (error) {
      for (const store of written) store.clear();
      if (aside) {
        const back = aside;
        try { renameWithRetry(path.join(this.o.dataDir, back.to), path.join(this.o.dataDir, back.from)); } catch { this.log(`The entry moved aside to ${back.to} ${IN_DATA} could not be put back; it stays there.`); }
      }
      throw error;
    }
    this.failing.delete(IDENTITY_FILE);
    this.rec = { kind: 'ok', record, stamp };
    try {
      retireUnnamedKeyFiles(this.o.dataDir, record);
    } catch (error) {
      this.log(`An earlier key file could not be moved into retired/ (${(error as NodeJS.ErrnoException).code ?? 'error'}); it stays where it is.`);
    }
    this.drop();
    const device = fresh.device ? { state: 'readable' as const, key: fresh.device } : null;
    this.held = { person: fresh.person ? { state: 'readable', key: fresh.person } : keepPerson ?? null, device };
  }
}
