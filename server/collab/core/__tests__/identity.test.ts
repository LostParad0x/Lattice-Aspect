import { peerIdFromPrivateKey, peerIdFromString } from '@libp2p/peer-id';
import { privateKeyFromProtobuf } from '@libp2p/crypto/keys';
import { describe, expect, it } from 'vitest';
import { DEVICE_ID_RE, PERSON_ID_RE } from '../../../../shared/collab/ids.js';
import { delegationBodySchema, revocationBodySchema } from '../../../../shared/collab/protocol.js';
import { canonicalBytes, fromB64url, toB64url, utf8 } from '../bytes.js';
import {
  EMPTY_REVOCATION, SIGNING_DOMAINS, authorisedDevices, beginRestoredIdentity, checkDelegation, createDelegation, createDeviceKey, createPersonKey, createRevocation,
  deviceIdFromPublicKey, deviceKeyFromMarshalled, deviceKeyFromSeed, deviceLibp2pKey, generateDeviceKey, isRevoked, marshalDeviceKey, mergeRevocation, openStatement,
  personKeyFromSeed, publicKeyOfDevice, publicKeyOfPerson, signBytes, verifyBytes,
} from '../identity.js';
import { T0, seededRandom } from './fixtures.js';

// Person and device identity (architecture record decision 7; acceptance A09). Pure: keys from a seeded source, a fixed clock.
const random = seededRandom('identity');

describe('ids derived from keys', () => {
  it('derives a stable person id that carries its own public key', () => {
    const seed = random(32);
    const a = personKeyFromSeed(seed), b = personKeyFromSeed(seed);
    expect(a.personId).toBe(b.personId);
    expect(a.personId).toMatch(PERSON_ID_RE);
    expect(publicKeyOfPerson(a.personId)).toEqual(a.publicKey);
    expect(publicKeyOfPerson('pid1_short')).toBeNull();
    expect(createPersonKey(random).personId).not.toBe(a.personId);
  });

  it("makes the device id the device key's libp2p peer id, both ways", async () => {
    const device = await generateDeviceKey();
    expect(device.deviceId).toMatch(DEVICE_ID_RE);
    // the engine starts its libp2p node with this key: its peer id is the device id
    const lp = await deviceLibp2pKey(device);
    expect(peerIdFromPrivateKey(lp).toString()).toBe(device.deviceId);
    // and back: the peer id the transport authenticates gives the key that checks the device's signatures
    expect(new Uint8Array(peerIdFromString(device.deviceId).publicKey!.raw)).toEqual(device.publicKey);
    expect(publicKeyOfDevice(device.deviceId)).toEqual(device.publicKey);
    expect(deviceIdFromPublicKey(device.publicKey)).toBe(device.deviceId);
    // libp2p's protobuf form round-trips to the same device
    const marshalled = await marshalDeviceKey(device);
    expect(peerIdFromPrivateKey(privateKeyFromProtobuf(marshalled)).toString()).toBe(device.deviceId);
    expect(deviceKeyFromMarshalled(marshalled)).toEqual(device);
    // a seed-made key is the same kind of key
    const seeded = createDeviceKey(random);
    expect(peerIdFromPrivateKey(await deviceLibp2pKey(seeded)).toString()).toBe(seeded.deviceId);
    expect(deviceKeyFromSeed(seeded.seed).deviceId).toBe(seeded.deviceId);
  });

  it("signs exactly as libp2p does with the same key, and checks libp2p's signatures", async () => {
    const device = createDeviceKey(random), lp = await deviceLibp2pKey(device);
    const message = utf8('a command');
    const ours = signBytes(device.seed, '', message), theirs = await lp.sign(message);
    expect(toB64url(ours)).toBe(toB64url(theirs));
    expect(verifyBytes(device.publicKey, '', message, theirs)).toBe(true);
    // the signing domain separates kinds of signature: a statement signature is not a command signature
    const stmt = signBytes(device.seed, SIGNING_DOMAINS.statement, message);
    expect(verifyBytes(device.publicKey, SIGNING_DOMAINS.command, message, stmt)).toBe(false);
  });

  it('refuses anything that is not an Ed25519 device id', () => {
    for (const bad of ['', 'device', '12D3KooW', 'QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N', `12D3KooW${'0'.repeat(44)}`, '16Uiu2HAmPLe7Mzm8TsYUubgCAW1aJoeFScxrLj8ppHFivPo97bUZ']) {
      expect(publicKeyOfDevice(bad), bad).toBeNull();
    }
  });
});

describe('device delegations', () => {
  const person = createPersonKey(random), other = createPersonKey(random);
  const device = createDeviceKey(random), device2 = createDeviceKey(random);

  it('checks a delegation signed by the person for the device', () => {
    const d = createDelegation(person, { deviceId: device.deviceId, seq: 1, notBefore: T0 });
    expect(checkDelegation(d, { personId: person.personId, deviceId: device.deviceId, now: T0 })).toMatchObject({ ok: true, body: { seq: 1, deviceId: device.deviceId } });
    expect(checkDelegation(d, { personId: other.personId, now: T0 })).toMatchObject({ ok: false, code: 'person-mismatch' });
    expect(checkDelegation(d, { deviceId: device2.deviceId, now: T0 })).toMatchObject({ ok: false, code: 'device-mismatch' });
  });

  it('refuses a changed body, a signature by anyone else, and a device key passing as the person', () => {
    const d = createDelegation(person, { deviceId: device.deviceId, seq: 1, notBefore: T0 });
    const body = JSON.parse(Buffer.from(fromB64url(d.body)!).toString('utf8'));
    const changed = { ...d, body: toB64url(canonicalBytes({ ...body, deviceId: device2.deviceId })) };
    expect(checkDelegation(changed, { now: T0 })).toMatchObject({ ok: false, code: 'bad-signature' });
    // someone else signs a delegation naming this person
    const forged = { body: d.body, signature: toB64url(signBytes(other.seed, SIGNING_DOMAINS.statement, fromB64url(d.body)!)) };
    expect(checkDelegation(forged, { now: T0 })).toMatchObject({ ok: false, code: 'bad-signature' });
    // the device signs its own delegation, as if it were the person
    const selfSigned = { body: d.body, signature: toB64url(signBytes(device.seed, SIGNING_DOMAINS.statement, fromB64url(d.body)!)) };
    expect(checkDelegation(selfSigned, { now: T0 })).toMatchObject({ ok: false, code: 'bad-signature' });
    expect(checkDelegation({ body: '!!', signature: d.signature }, { now: T0 })).toMatchObject({ ok: false, code: 'malformed' });
    // a revocation is not a delegation, even with a good signature
    const r = createRevocation(person, { seq: 2, devices: [device.deviceId] });
    expect(checkDelegation(r, { now: T0 })).toMatchObject({ ok: false, code: 'malformed' });
    expect(openStatement(r, revocationBodySchema).ok).toBe(true);
    expect(openStatement(r, delegationBodySchema).ok).toBe(false);
  });

  it('keeps a validity window with the clock skew allowance, and only for the window', () => {
    const skew = 5 * 60_000;
    const d = createDelegation(person, { deviceId: device.deviceId, seq: 1, notBefore: T0 + 60_000, notAfter: T0 + 3_600_000 });
    expect(checkDelegation(d, { now: T0, skewMs: skew }).ok).toBe(true);
    expect(checkDelegation(d, { now: T0 - skew, skewMs: skew })).toMatchObject({ ok: false, code: 'not-yet-valid' });
    expect(checkDelegation(d, { now: T0 + 3_600_000 + skew - 1, skewMs: skew }).ok).toBe(true);
    expect(checkDelegation(d, { now: T0 + 3_600_000 + skew + 1, skewMs: skew })).toMatchObject({ ok: false, code: 'expired' });
  });
});

describe('revocation', () => {
  const person = createPersonKey(random);
  const laptop = createDeviceKey(random), phone = createDeviceKey(random), spare = createDeviceKey(random);

  it('voids a named device below the statement, and a later delegation brings it back deliberately', () => {
    const d1 = createDelegation(person, { deviceId: laptop.deviceId, seq: 1, notBefore: T0 });
    const d2 = createDelegation(person, { deviceId: phone.deviceId, seq: 2, notBefore: T0 });
    const r3 = createRevocation(person, { seq: 3, devices: [laptop.deviceId] });
    expect(authorisedDevices(person.personId, [d1, d2], [], T0)).toEqual([laptop.deviceId, phone.deviceId].sort());
    // a second device for one person, and then the old one revoked: the person and the other device are unaffected
    expect(authorisedDevices(person.personId, [d1, d2], [r3], T0)).toEqual([phone.deviceId]);
    const d4 = createDelegation(person, { deviceId: laptop.deviceId, seq: 4, notBefore: T0 });
    expect(authorisedDevices(person.personId, [d1, d2, d4], [r3], T0)).toEqual([laptop.deviceId, phone.deviceId].sort());
  });

  it('merges in any order to the same state, and an old statement replayed changes nothing', () => {
    const bodies = [
      { seq: 3, floorSeq: 0, devices: [laptop.deviceId] }, { seq: 7, floorSeq: 5, devices: [] }, { seq: 9, floorSeq: 0, devices: [phone.deviceId, laptop.deviceId] },
    ].map((b) => ({ v: 1 as const, kind: 'device-revocation' as const, personId: person.personId, ...b }));
    const orders = [[0, 1, 2], [2, 1, 0], [1, 0, 2], [2, 0, 1, 0, 2]];
    const results = orders.map((o) => o.reduce((s, i) => mergeRevocation(s, bodies[i]!), EMPTY_REVOCATION));
    for (const r of results) expect(r).toEqual(results[0]);
    expect(results[0]).toEqual({ floorSeq: 5, devices: { [laptop.deviceId]: 9, [phone.deviceId]: 9 } });
    expect(isRevoked(results[0], spare.deviceId, 4)).toBe(true);
    expect(isRevoked(results[0], spare.deviceId, 5)).toBe(false);
    expect(isRevoked(results[0], phone.deviceId, 8)).toBe(true);
    expect(isRevoked(results[0], phone.deviceId, 10)).toBe(false);
  });

  it('ignores revocations signed by someone else', () => {
    const intruder = createPersonKey(random);
    const d1 = createDelegation(person, { deviceId: laptop.deviceId, seq: 1, notBefore: T0 });
    const theirs = createRevocation(intruder, { seq: 50, floorSeq: 50 });
    expect(authorisedDevices(person.personId, [d1], [theirs], T0)).toEqual([laptop.deviceId]);
  });

  it('authorises no old device after a restore: only the device the key was restored on, until the person re-delegates', () => {
    const d1 = createDelegation(person, { deviceId: laptop.deviceId, seq: 1, notBefore: T0 });
    const d2 = createDelegation(person, { deviceId: phone.deviceId, seq: 2, notBefore: T0 });
    const restored = beginRestoredIdentity(person, { knownSeq: 2, device: spare.deviceId, now: T0 });
    const delegations = [d1, d2, restored.delegation];
    expect(authorisedDevices(person.personId, delegations, [restored.revocation], T0)).toEqual([spare.deviceId]);
    const again = createDelegation(person, { deviceId: phone.deviceId, seq: restored.nextSeq, notBefore: T0 });
    expect(authorisedDevices(person.personId, [...delegations, again], [restored.revocation], T0)).toEqual([phone.deviceId, spare.deviceId].sort());
  });
});
