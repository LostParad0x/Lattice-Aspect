import { createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { generateKeyPair, generateKeyPairFromSeed, privateKeyFromProtobuf, privateKeyToProtobuf, publicKeyFromRaw } from '@libp2p/crypto/keys';
import { peerIdFromPublicKey, peerIdFromString } from '@libp2p/peer-id';
import type { ZodType } from 'zod/v3';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import { DEVICE_ID_RE, PERSON_ID_RE, type DeviceId, type PersonId } from '../../../shared/collab/ids.js';
import {
  delegationBodySchema, revocationBodySchema,
  type DelegationBody, type RevocationBody, type SignedStatement,
} from '../../../shared/collab/protocol.js';
import type { RevocationState } from '../../../shared/collab/records.js';
import { canonicalBytes, fromB64url, parseBoundedJson, toB64url, type RandomSource } from './bytes.js';
import { dict, own } from './maps.js';

/**
 * Person and device identity (docs/collab/ARCHITECTURE.md, decision 7). Both are Ed25519. The device key is the libp2p
 * peer identity, so `deviceId` is the device's peer id and the transport's authenticated peer is checked against it
 * directly. `personId` and `deviceId` are derived from the public keys and never change.
 *
 * Signing and checking use node:crypto (synchronous; Ed25519 signatures are deterministic, so they are byte for byte the
 * ones libp2p makes with the same key, which a test proves). @libp2p/crypto and @libp2p/peer-id give the peer id and the
 * key in the form the engine's libp2p node takes. A private key is a 32-byte seed; where it is kept is the identity
 * service's business (SecretStore), never this file's.
 */

export const cryptoRandom: RandomSource = (n) => new Uint8Array(randomBytes(n));

export interface PersonKey {
  personId: PersonId;
  seed: Uint8Array;
  publicKey: Uint8Array;
}
export interface DeviceKey {
  deviceId: DeviceId;
  seed: Uint8Array;
  publicKey: Uint8Array;
}

/** Each kind of signed bytes has its own prefix, so a signature made for one can never be passed off as another. */
export const SIGNING_DOMAINS = {
  statement: 'lattice-collab/statement/v1\n',
  command: 'lattice-collab/command/v1\n',
} as const;

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SEED_BYTES = 32;

function privateKeyObject(seed: Uint8Array): KeyObject {
  if (seed.byteLength !== SEED_BYTES) throw new Error('an Ed25519 seed is 32 bytes');
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(seed)]), format: 'der', type: 'pkcs8' });
}

/** Public key objects by key, so checking many signatures from one device does not rebuild its key each time. Bounded. */
const publicKeys = new Map<string, KeyObject>();
function publicKeyObject(publicKey: Uint8Array): KeyObject {
  const x = toB64url(publicKey);
  let key = publicKeys.get(x);
  if (!key) {
    key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
    if (publicKeys.size >= 512) publicKeys.delete(publicKeys.keys().next().value as string);
    publicKeys.set(x, key);
  }
  return key;
}

function publicFromSeed(seed: Uint8Array): Uint8Array {
  const jwk = createPublicKey(privateKeyObject(seed)).export({ format: 'jwk' });
  return new Uint8Array(Buffer.from(jwk.x as string, 'base64url'));
}

// ---------------------------------------------------------------- ids

export const personIdFromPublicKey = (publicKey: Uint8Array): PersonId => `pid1_${toB64url(publicKey)}`;

/** The public key a person id carries, or null for something that is not a person id. */
export function publicKeyOfPerson(personId: string): Uint8Array | null {
  if (!PERSON_ID_RE.test(personId)) return null;
  const key = fromB64url(personId.slice(5));
  return key && key.byteLength === 32 ? key : null;
}

/** The device id for an Ed25519 public key: its libp2p peer id as text. */
export const deviceIdFromPublicKey = (publicKey: Uint8Array): DeviceId => peerIdFromPublicKey(publicKeyFromRaw(publicKey)).toString();

/** The public key a device id (a libp2p Ed25519 peer id) carries, or null for anything else. */
export function publicKeyOfDevice(deviceId: string): Uint8Array | null {
  if (!DEVICE_ID_RE.test(deviceId)) return null;
  try {
    const peer = peerIdFromString(deviceId);
    if (peer.type !== 'Ed25519' || !peer.publicKey) return null;
    return new Uint8Array(peer.publicKey.raw);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- keys

export function personKeyFromSeed(seed: Uint8Array): PersonKey {
  const publicKey = publicFromSeed(seed);
  return { personId: personIdFromPublicKey(publicKey), seed: new Uint8Array(seed), publicKey };
}
export const createPersonKey = (random: RandomSource): PersonKey => personKeyFromSeed(random(SEED_BYTES));

export function deviceKeyFromSeed(seed: Uint8Array): DeviceKey {
  const publicKey = publicFromSeed(seed);
  return { deviceId: deviceIdFromPublicKey(publicKey), seed: new Uint8Array(seed), publicKey };
}
export const createDeviceKey = (random: RandomSource): DeviceKey => deviceKeyFromSeed(random(SEED_BYTES));

/** A new device key made by libp2p's own generator, as the engine would make one. */
export async function generateDeviceKey(): Promise<DeviceKey> {
  const key = await generateKeyPair('Ed25519');
  // libp2p keeps an Ed25519 private key as the seed followed by the public key
  return deviceKeyFromSeed(key.raw.subarray(0, SEED_BYTES));
}

/** The device key as the libp2p private key the engine's node is started with; its peer id is the device id. */
export const deviceLibp2pKey = (device: DeviceKey) => generateKeyPairFromSeed('Ed25519', device.seed);

/** The device key in libp2p's protobuf form, for a store that keeps keys the way libp2p reads them. */
export async function marshalDeviceKey(device: DeviceKey): Promise<Uint8Array> {
  return privateKeyToProtobuf(await deviceLibp2pKey(device));
}

/** A device key from libp2p's protobuf form; anything that is not an Ed25519 key is refused. */
export function deviceKeyFromMarshalled(bytes: Uint8Array): DeviceKey {
  const key = privateKeyFromProtobuf(bytes);
  if (key.type !== 'Ed25519') throw new Error('a device key must be Ed25519');
  return deviceKeyFromSeed(key.raw.subarray(0, SEED_BYTES));
}

// ---------------------------------------------------------------- signatures

export function signBytes(seed: Uint8Array, domain: string, bytes: Uint8Array): Uint8Array {
  return new Uint8Array(sign(null, Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from(bytes)]), privateKeyObject(seed)));
}

export function verifyBytes(publicKey: Uint8Array, domain: string, bytes: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.byteLength !== 32 || signature.byteLength !== 64) return false;
  try {
    return verify(null, Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from(bytes)]), publicKeyObject(publicKey), signature);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- statements: delegations and revocations

export function signStatement(person: PersonKey, body: DelegationBody | RevocationBody): SignedStatement {
  if (body.personId !== person.personId) throw new Error('a statement is signed by the person it names');
  const bytes = canonicalBytes(body);
  return { body: toB64url(bytes), signature: toB64url(signBytes(person.seed, SIGNING_DOMAINS.statement, bytes)) };
}

export type StatementCheck<T> = { ok: true; body: T } | { ok: false; code: 'malformed' | 'bad-signature'; detail: string };

/** Decodes a statement, checks its shape and checks it was signed by the person it names. */
export function openStatement<T extends { personId: string }>(statement: SignedStatement, schema: ZodType<T, any, any>): StatementCheck<T> {
  const bytes = fromB64url(statement.body), signature = fromB64url(statement.signature);
  if (!bytes || !signature) return { ok: false, code: 'malformed', detail: 'The statement is not valid base64url.' };
  const parsed = parseBoundedJson(bytes, COLLAB_LIMITS.statementBytes, 4);
  if (!parsed.ok) return { ok: false, code: 'malformed', detail: `The statement is ${parsed.reason}.` };
  const body = schema.safeParse(parsed.value);
  if (!body.success) return { ok: false, code: 'malformed', detail: 'The statement does not have the expected fields.' };
  const key = publicKeyOfPerson(body.data.personId);
  if (!key || !verifyBytes(key, SIGNING_DOMAINS.statement, bytes, signature)) return { ok: false, code: 'bad-signature', detail: 'The statement was not signed by the person it names.' };
  return { ok: true, body: body.data };
}

export function createDelegation(person: PersonKey, input: { deviceId: DeviceId; seq: number; notBefore: number; notAfter?: number | null; label?: string }): SignedStatement {
  const body: DelegationBody = { v: 1, kind: 'device-delegation', personId: person.personId, deviceId: input.deviceId, seq: input.seq, notBefore: input.notBefore, notAfter: input.notAfter ?? null, ...(input.label ? { label: input.label } : {}) };
  return signStatement(person, delegationBodySchema.parse(body));
}

export function createRevocation(person: PersonKey, input: { seq: number; floorSeq?: number; devices?: DeviceId[] }): SignedStatement {
  const body: RevocationBody = { v: 1, kind: 'device-revocation', personId: person.personId, seq: input.seq, floorSeq: input.floorSeq ?? 0, devices: input.devices ?? [] };
  return signStatement(person, revocationBodySchema.parse(body));
}

export const EMPTY_REVOCATION: RevocationState = { floorSeq: 0, devices: dict() };

/** Merges a revocation into a person's state by taking maxima: any order, any repetition, same result. */
export function mergeRevocation(state: RevocationState | undefined, body: RevocationBody): RevocationState {
  const devices = dict(state?.devices);
  for (const d of body.devices) devices[d] = Math.max(own(devices, d) ?? 0, body.seq);
  return { floorSeq: Math.max(state?.floorSeq ?? 0, body.floorSeq), devices };
}

export function isRevoked(state: RevocationState | undefined, deviceId: DeviceId, delegationSeq: number): boolean {
  if (!state) return false;
  if (delegationSeq < state.floorSeq) return true;
  const named = own(state.devices, deviceId);
  return named !== undefined && delegationSeq < named;
}

export type DelegationCode = 'malformed' | 'bad-signature' | 'person-mismatch' | 'device-mismatch' | 'not-yet-valid' | 'expired' | 'revoked';
export type DelegationCheck = { ok: true; body: DelegationBody } | { ok: false; code: DelegationCode; detail: string };

/**
 * Checks a device delegation: signed by the person, naming the device, inside its validity window (with the clock skew
 * allowance, since the window was set on another machine's clock) and not revoked.
 */
export function checkDelegation(statement: SignedStatement, input: { personId?: PersonId; deviceId?: DeviceId; now: number; skewMs?: number; revocation?: RevocationState }): DelegationCheck {
  const opened = openStatement(statement, delegationBodySchema);
  if (!opened.ok) return opened;
  const body = opened.body, skew = input.skewMs ?? COLLAB_LIMITS.clockSkewMs;
  if (input.personId !== undefined && body.personId !== input.personId) return { ok: false, code: 'person-mismatch', detail: 'The delegation is for another person.' };
  if (input.deviceId !== undefined && body.deviceId !== input.deviceId) return { ok: false, code: 'device-mismatch', detail: 'The delegation is for another device.' };
  if (input.now + skew < body.notBefore) return { ok: false, code: 'not-yet-valid', detail: 'The delegation is not valid yet.' };
  if (body.notAfter !== null && input.now - skew > body.notAfter) return { ok: false, code: 'expired', detail: 'The delegation has expired.' };
  if (isRevoked(input.revocation, body.deviceId, body.seq)) return { ok: false, code: 'revoked', detail: 'The person revoked this device.' };
  return { ok: true, body };
}

/**
 * The devices a person currently authorises, from every delegation and revocation they signed that is known here.
 * Statements that fail their signature or name someone else are ignored; the newest valid delegation of each device counts.
 */
export function authorisedDevices(personId: PersonId, delegations: SignedStatement[], revocations: SignedStatement[], now: number, skewMs = COLLAB_LIMITS.clockSkewMs): DeviceId[] {
  let state: RevocationState = EMPTY_REVOCATION;
  for (const r of revocations) {
    const opened = openStatement(r, revocationBodySchema);
    if (opened.ok && opened.body.personId === personId) state = mergeRevocation(state, opened.body);
  }
  const devices = new Set<DeviceId>();
  for (const d of delegations) {
    const checked = checkDelegation(d, { personId, now, skewMs, revocation: state });
    if (checked.ok) devices.add(checked.body.deviceId);
  }
  return [...devices].sort();
}

/**
 * How far a restore moves the person's statement counter past what the backup knew. A backup is older than the newest
 * statements by nature, so the floor cannot be the backup's count plus a little (fix pass, 2026-11-22: devices delegated
 * after the backup stayed authorised). 2^32 statements will never be signed between a backup and its restore, so the
 * jump clears every one; and a sequence is a JavaScript number, exact to 2^53, which leaves room for two million
 * restores from the newest backup each time.
 */
export const RESTORE_JUMP = 2 ** 32;

/**
 * After a person key is restored from a backup: a revocation that raises the floor above every statement the person can
 * have signed, and a delegation for the device the key was restored on. No old device stays authorised because of the
 * restore; each needs a new delegation, given deliberately. The floor is the larger of `knownSeq + 2^32` and `now` (in
 * milliseconds, about 2^41 today): the second keeps a restore from an even older backup, after an earlier restore, above
 * that earlier floor, since ordinary counters never come near the clock's value. Either way the floor only voids more.
 */
export function beginRestoredIdentity(person: PersonKey, input: { knownSeq: number; device: DeviceId; now: number; label?: string }): { revocation: SignedStatement; delegation: SignedStatement; nextSeq: number } {
  const floor = Math.max(input.knownSeq + RESTORE_JUMP, Math.floor(input.now)) + 2;
  if (!Number.isSafeInteger(floor + 1)) throw new Error('the statement counter has no room left for another restore');
  return {
    revocation: createRevocation(person, { seq: floor - 1, floorSeq: floor }),
    delegation: createDelegation(person, { deviceId: input.device, seq: floor, notBefore: input.now, ...(input.label ? { label: input.label } : {}) }),
    nextSeq: floor + 1,
  };
}

/**
 * When a host refuses a device with `floor-too-low` (a later floor exists than the backup knew, set by an earlier restore
 * on a clock that ran ahead of this one, for instance): a new floor and delegation above the floor the host reported.
 * The jump is the restore's (2^32), so every device delegated under the earlier floor is voided too. Only the person
 * key can sign these; the host accepts them like any revocation and delegation of that person.
 */
export function reissueAboveFloor(person: PersonKey, input: { knownFloor: number; device: DeviceId; now: number; label?: string }): { revocation: SignedStatement; delegation: SignedStatement; nextSeq: number } {
  if (!Number.isSafeInteger(input.knownFloor) || input.knownFloor < 0) throw new Error('the floor must be a whole number');
  const floor = input.knownFloor + RESTORE_JUMP + 2;
  if (!Number.isSafeInteger(floor + 1)) throw new Error('the statement counter has no room left above that floor');
  return {
    revocation: createRevocation(person, { seq: floor - 1, floorSeq: floor }),
    delegation: createDelegation(person, { deviceId: input.device, seq: floor, notBefore: input.now, ...(input.label ? { label: input.label } : {}) }),
    nextSeq: floor + 1,
  };
}
