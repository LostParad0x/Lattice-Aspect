import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEVICE_ID_RE, PERSON_ID_RE } from '../../../../shared/collab/ids.js';
import { delegationBodySchema, revocationBodySchema, type SignedStatement } from '../../../../shared/collab/protocol.js';
import { canonicalBytes, fromB64url, toB64url } from '../../core/bytes.js';
import { decodeIdentityBackup } from '../../core/backup.js';
import {
  EMPTY_REVOCATION, RESTORE_JUMP, SIGNING_DOMAINS, authorisedDevices, checkDelegation, createDeviceKey, cryptoRandom, deviceKeyFromMarshalled, mergeRevocation,
  openStatement, signBytes,
} from '../../core/identity.js';
import { delegationCode, deviceCode } from '../codes.js';
import { IDENTITY_FILE, readIdentityRecord } from '../record.js';
import { PASS, dataDir, makeUnreadable, refused, service, shown, snapshot } from './helpers.js';

/**
 * The identity service (Shared projects package 1D) with a stand-in for DPAPI only (server/__tests__/fixtures): what
 * one "Windows user" protects only that user can read, the way a Windows reset leaves keys the new sign-in cannot read.
 * No network, no process, a cheap backup key derivation. Every folder is a temporary one. The fix pass's own tests, each
 * written to fail before its fix, are in identity-fixes.test.ts.
 */

describe('identity: creation, states, holding the keys', () => {
  it('nothing exists until create; create makes both keys, the delegation and the profile; keys are read once and lock drops them', async () => {
    const dir = dataDir(), logs: string[] = [];
    const { s, protector } = service(dir, 'user-a', logs);
    expect(await s.status()).toMatchObject({ state: 'none', role: null, personId: null, keys: null, recovery: [], confirmNeeded: false });
    expect(s.devices()).toEqual({ role: null, personId: null, devices: [], revocationSeq: 0 });
    expect(snapshot(dir)).toEqual({});
    expect(protector.calls).toEqual({ protect: 0, unprotect: 0 });

    const made = await s.create({ displayName: 'Tester', deviceLabel: 'Desk PC' });
    expect(made).toMatchObject({ state: 'ready', role: 'person', profile: { displayName: 'Tester', avatar: null }, deviceLabel: 'Desk PC', keys: { person: 'readable', device: 'readable' }, deviceCode: null, recovery: [], retired: [], confirmNeeded: true });
    expect(made.personId).toMatch(PERSON_ID_RE);
    expect(made.deviceId).toMatch(DEVICE_ID_RE);
    expect(made.fingerprint).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(Object.keys(snapshot(dir)).sort()).toEqual(['collab/identity/device-key.2.json', 'collab/identity/identity.json', 'collab/identity/person-key.1.json']);
    // the public file names the ids and holds the device's delegation, signed by the person key for this device
    const read = readIdentityRecord(dir);
    expect(read.kind).toBe('ok');
    if (read.kind !== 'ok') return;
    expect(checkDelegation(read.record.delegation!, { personId: made.personId!, deviceId: made.deviceId!, now: Date.now() }).ok).toBe(true);
    // each key went through the protector once and was read back once, by SecretStore
    expect(protector.calls).toEqual({ protect: 2, unprotect: 2 });
    await s.status(); await s.status();
    expect(protector.calls.unprotect).toBe(2);
    await s.lock();
    expect((await s.status()).state).toBe('ready');
    expect(protector.calls.unprotect).toBe(4);
    // another process start: read once, then held
    const again = service(dir);
    expect((await again.s.status()).state).toBe('ready');
    await again.s.status();
    expect(again.protector.calls).toEqual({ protect: 0, unprotect: 2 });
    expect(again.s.publicIdentity()).toMatchObject({ role: 'person', personId: made.personId, deviceId: made.deviceId, profile: { displayName: 'Tester' } });

    await refused(s.create({ displayName: 'Again' }), 'ALREADY_SET_UP');
    expect(logs.some((l) => /set up/.test(l))).toBe(true);
  });

  it('two creates at once: one identity is made, the other is refused', async () => {
    const dir = dataDir(), { s } = service(dir);
    const results = await Promise.allSettled([s.create({ displayName: 'One' }), s.create({ displayName: 'Two' })]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(Object.keys(snapshot(dir)).filter((f) => /-key\./.test(f))).toHaveLength(2);
  });

  it('a failure while replacing an identity leaves the old one exactly as it was', async () => {
    const dir = dataDir(), { s, protector } = service(dir);
    const first = await s.create({ displayName: 'Kept' });
    const before = snapshot(dir);
    const protect = protector.protect.bind(protector);
    let n = 0;
    protector.protect = (plain: string) => (++n === 2 ? Promise.reject(Object.assign(new Error('Windows could not protect or read the stored secret for this Windows user.'), { code: 'UNAVAILABLE' })) : protect(plain));
    await expect(s.fresh({ displayName: 'Lost', confirm: shown(first) })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(snapshot(dir)).toEqual(before);
    expect(await s.status()).toMatchObject({ state: 'ready', personId: first.personId, deviceId: first.deviceId });
    const fresh = service(dir);
    expect(await fresh.s.status()).toMatchObject({ state: 'ready', personId: first.personId });
  });

  it('hands the engine the device key and delegation only when this device is ready, and says so without the key', async () => {
    const dir = dataDir(), logs: string[] = [], { s } = service(dir, 'user-a', logs);
    await refused(s.engineIdentity(), 'NOT_SET_UP');
    const made = await s.create({ displayName: 'Tester' });
    const engine = await s.engineIdentity();
    expect(engine).toMatchObject({ personId: made.personId, deviceId: made.deviceId, revocations: [] });
    expect(deviceKeyFromMarshalled(fromB64url(engine.deviceKey)!).deviceId).toBe(made.deviceId);
    expect(checkDelegation(engine.delegation, { personId: made.personId!, deviceId: made.deviceId!, now: Date.now() }).ok).toBe(true);
    expect(logs.join('\n')).not.toContain(engine.deviceKey);
    const pending = service(dataDir()).s;
    await pending.prepareDevice({});
    await refused(pending.engineIdentity(), 'NOT_SET_UP');
    await makeUnreadable(dir, 'device');
    await refused(service(dir).s.engineIdentity(), 'KEYS_UNREADABLE');
  });

  it('a damaged identity file is unreadable with its choices, and is copied aside, never deleted, by the recovery', async () => {
    const dir = dataDir();
    fs.mkdirSync(path.join(dir, 'collab', 'identity'), { recursive: true });
    fs.writeFileSync(path.join(dir, IDENTITY_FILE), '{ not json');
    const { s } = service(dir);
    const status = await s.status();
    expect(status).toMatchObject({ state: 'unreadable', personId: null, deviceId: null, recovery: ['restore', 'fresh', 'prepare-device'], confirmNeeded: true });
    expect((await s.fresh({ displayName: 'New', confirm: shown(status) })).state).toBe('ready');
    const kept = fs.readdirSync(path.join(dir, 'collab', 'identity')).filter((f) => f.startsWith('identity.json.unreadable-'));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, 'collab', 'identity', kept[0]!), 'utf8')).toBe('{ not json');
  });

  it('an identity file from a newer version is read-only: every change is refused and the file is untouched', async () => {
    const dir = dataDir();
    fs.mkdirSync(path.join(dir, 'collab', 'identity'), { recursive: true });
    fs.writeFileSync(path.join(dir, IDENTITY_FILE), JSON.stringify({ version: 2, whatever: true }));
    const before = snapshot(dir), { s } = service(dir);
    const status = await s.status();
    expect(status).toMatchObject({ state: 'unreadable', recovery: [] });
    expect(status.readOnly).toMatch(/newer version/);
    const any = { personId: null, deviceId: null };
    await refused(s.fresh({ displayName: 'x', confirm: any }), 'READ_ONLY');
    await refused(s.prepareDevice({ confirm: any }), 'READ_ONLY');
    await refused(s.restore({ file: new Uint8Array(10), passphrase: PASS, confirm: any }), 'READ_ONLY');
    await refused(s.profile({ displayName: 'x' }), 'READ_ONLY');
    expect(snapshot(dir)).toEqual(before);
  });
});

describe('identity: recovery from unreadable and partial', () => {
  it('unreadable after a Windows reset: restore from the backup makes a NEW device key, and no earlier device is authorised by it', async () => {
    const dir = dataDir();
    const a = service(dir).s;
    const made = await a.create({ displayName: 'Tester' });
    const backup = await a.backup(PASS);
    // a second device authorised after the backup was made: the restore must void it too
    const b = service(dataDir()).s;
    const bStatus = await b.prepareDevice({ deviceLabel: 'Laptop' });
    const given = await a.authorise({ code: bStatus.deviceCode!, label: 'Laptop' });
    expect((await b.importDelegation({ code: given.delegationCode, personId: made.personId! })).state).toBe('ready');

    const reset = service(dir, 'user-b');
    const lost = await reset.s.status();
    expect(lost).toMatchObject({ state: 'unreadable', role: 'person', personId: made.personId, keys: { person: 'unreadable', device: 'unreadable' }, recovery: ['restore', 'fresh', 'prepare-device'] });
    expect(lost.note).toMatch(/another Windows sign-in/);
    await refused(reset.s.backup(PASS), 'KEYS_UNREADABLE');
    await refused(reset.s.authorise({ code: bStatus.deviceCode! }), 'KEYS_UNREADABLE');

    const before = snapshot(dir);
    await refused(reset.s.restore({ file: backup.bytes, passphrase: 'not the passphrase at all', confirm: shown(lost) }), 'WRONG_PASSPHRASE');
    expect(snapshot(dir)).toEqual(before);

    const restored = await reset.s.restore({ file: backup.bytes, passphrase: PASS, deviceLabel: 'Desk PC', confirm: shown(lost) });
    expect(restored.restored).toMatchObject({ personId: made.personId, samePerson: true, previousDeviceId: made.deviceId, previousDeviceAuthorised: false });
    expect(restored.restored.message).toMatch(/authorises no device you used before/);
    expect(restored.status).toMatchObject({ state: 'ready', personId: made.personId, profile: { displayName: 'Tester' }, retired: [] });
    const newDevice = restored.status.deviceId!;
    expect(newDevice).not.toBe(made.deviceId);

    const devices = reset.s.devices();
    const byId = Object.fromEntries(devices.devices.map((d) => [d.deviceId, d.status]));
    expect(byId).toEqual({ [made.deviceId!]: 'revoked', [bStatus.deviceId!]: 'revoked', [newDevice]: 'authorised' });
    expect(devices.devices[0]).toMatchObject({ deviceId: newDevice, thisDevice: true });
    // the same answer from the core over every statement this person signed
    const read = readIdentityRecord(dir);
    if (read.kind !== 'ok') throw new Error('no identity');
    const delegations = [...read.record.issued.map((i) => i.statement), b.publicIdentity()!.delegation!];
    expect(authorisedDevices(made.personId!, delegations, reset.s.revocationsSince(0).statements.map((x) => x.statement), Date.now())).toEqual([newDevice]);
    // the floor is the core's: past every statement since the backup, so the delegation made after it is void as well
    expect(read.record.revocations.at(-1)!.floorSeq).toBeGreaterThan(RESTORE_JUMP);
    // the unreadable key files are kept, moved aside
    expect(fs.readdirSync(path.join(dir, 'collab', 'identity', 'retired')).sort()).toEqual(['device-key.2.json', 'person-key.1.json']);
  });

  it('unreadable: a fresh identity keeps the old public identity as retired; another replacement needs the new confirm', async () => {
    const dir = dataDir();
    const made = await service(dir).s.create({ displayName: 'Old' });
    const reset = service(dir, 'user-b').s;
    const fresh = await reset.fresh({ displayName: 'New', confirm: shown(made) });
    expect(fresh).toMatchObject({ state: 'ready', profile: { displayName: 'New' } });
    expect(fresh.personId).not.toBe(made.personId);
    expect(fresh.retired).toEqual([{ personId: made.personId, deviceId: made.deviceId, retiredAt: expect.any(Number), reason: 'fresh' }]);

    const before = snapshot(dir);
    await refused(reset.fresh({ displayName: 'Again' }), 'CONFIRM_REQUIRED');
    await refused(reset.prepareDevice({}), 'CONFIRM_REQUIRED');
    await refused(reset.restore({ file: new Uint8Array(100), passphrase: PASS }), 'CONFIRM_REQUIRED');
    // the old confirm names an identity that is no longer here
    await refused(reset.fresh({ displayName: 'Again', confirm: shown(made) }), 'CONFIRM_REQUIRED');
    expect(snapshot(dir)).toEqual(before);
    const again = await reset.fresh({ displayName: 'Again', confirm: shown(fresh) });
    expect(again.retired.map((r) => r.personId)).toEqual([made.personId, fresh.personId]);
  });

  it('partial, this device\'s key lost: a new device key under the readable person key revokes the old one', async () => {
    const dir = dataDir();
    const made = await service(dir).s.create({ displayName: 'Tester' });
    await makeUnreadable(dir, 'device');
    const s = service(dir).s;
    expect(await s.status()).toMatchObject({ state: 'partial', keys: { person: 'readable', device: 'unreadable' }, recovery: ['recover-device', 'restore', 'fresh'] });
    const recovered = await s.recoverDevice({ deviceLabel: 'Desk PC', confirm: shown(made) });
    expect(recovered.previousDeviceId).toBe(made.deviceId);
    expect(recovered.status).toMatchObject({ state: 'ready', personId: made.personId, keys: { person: 'readable', device: 'readable' } });
    const byId = Object.fromEntries(s.devices().devices.map((d) => [d.deviceId, d.status]));
    expect(byId).toEqual({ [made.deviceId!]: 'revoked', [recovered.status.deviceId!]: 'authorised' });
    await refused(s.recoverDevice({ confirm: shown(recovered.status) }), 'NOT_RECOVERABLE');
    expect((await service(dir).s.status()).state).toBe('ready');
  });

  it('partial, this device\'s key lost: a restore from the backup works too', async () => {
    const dir = dataDir();
    const a = service(dir).s;
    const made = await a.create({ displayName: 'Tester' });
    const backup = await a.backup(PASS);
    await makeUnreadable(dir, 'device');
    const s = service(dir).s;
    expect((await s.status()).state).toBe('partial');
    const restored = await s.restore({ file: backup.bytes, passphrase: PASS, confirm: shown(made) });
    expect(restored.status).toMatchObject({ state: 'ready', personId: made.personId });
    expect(restored.restored.previousDeviceAuthorised).toBe(false);
  });

  it('partial, the person key lost: no new device key is offered; a fresh identity or a restore are', async () => {
    const dir = dataDir();
    const a = service(dir).s;
    const made = await a.create({ displayName: 'Tester' });
    const backup = await a.backup(PASS);
    await makeUnreadable(dir, 'person');
    const s = service(dir).s;
    expect(await s.status()).toMatchObject({ state: 'partial', keys: { person: 'unreadable', device: 'readable' }, recovery: ['restore', 'fresh'] });
    await refused(s.recoverDevice({ confirm: shown(made) }), 'NOT_RECOVERABLE');
    await refused(s.backup(PASS), 'KEYS_UNREADABLE');
    const restored = await s.restore({ file: backup.bytes, passphrase: PASS, confirm: shown(made) });
    expect(restored.status).toMatchObject({ state: 'ready', personId: made.personId });

    const other = dataDir();
    const made2 = await service(other).s.create({ displayName: 'Other' });
    await makeUnreadable(other, 'person');
    const fresh = await service(other).s.fresh({ displayName: 'Other again', confirm: shown(made2) });
    expect(fresh.state).toBe('ready');
    expect(fresh.retired[0]).toMatchObject({ personId: made2.personId, reason: 'fresh' });
  });
});

describe('identity: the backup', () => {
  it('holds the person key only; a short passphrase, a wrong one, a changed byte and another file are refused and change nothing', async () => {
    const dir = dataDir(), logs: string[] = [];
    const { s } = service(dir, 'user-a', logs);
    const made = await s.create({ displayName: 'Tester' });
    await refused(s.backup('too short'), 'BAD_REQUEST');
    const backup = await s.backup(PASS);
    expect(backup.fileName).toMatch(/^lattice-aspect-identity-\d{4}-\d{2}-\d{2}\.lattice-identity$/);
    expect((await s.status()).lastBackupAt).toEqual(expect.any(Number));
    const opened = decodeIdentityBackup(backup.bytes, PASS);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(Object.keys(opened).sort()).toEqual(['label', 'ok', 'person', 'seq']);
    expect(opened.person.personId).toBe(made.personId);

    const reset = service(dir, 'user-b').s, confirm = shown(made);
    const before = snapshot(dir);
    const flipped = (at: number) => { const b = new Uint8Array(backup.bytes); b[at] = b[at]! ^ 0x01; return b; };
    await refused(reset.restore({ file: flipped(backup.bytes.length - 20), passphrase: PASS, confirm }), 'BACKUP_DAMAGED');
    // a byte of the salt: the derived key no longer matches the file's check, which reads as a wrong passphrase
    await refused(reset.restore({ file: flipped(30), passphrase: PASS, confirm }), 'WRONG_PASSPHRASE');
    await refused(reset.restore({ file: new Uint8Array(Buffer.from('this is not a backup file, only some words that are long enough to pass the size check and more')), passphrase: PASS, confirm }), 'NOT_A_BACKUP');
    await refused(reset.restore({ file: backup.bytes, passphrase: `${PASS}!`, confirm }), 'WRONG_PASSPHRASE');
    expect(snapshot(dir)).toEqual(before);
    expect(logs.join('\n')).not.toContain(PASS);
  });
});

describe('identity: a second device', () => {
  it('authorise by the other installation\'s code, import there; own code, damaged code, wrong person, wrong device, forged and replayed delegations refused', async () => {
    const a = service(dataDir()).s, b = service(dataDir()).s, q = service(dataDir()).s, d = service(dataDir()).s;
    const p = await a.create({ displayName: 'Person P' });
    const other = await q.create({ displayName: 'Person Q' });
    const pending = await b.prepareDevice({ deviceLabel: 'Laptop' });
    expect(pending).toMatchObject({ state: 'pending', role: 'device', personId: null, fingerprint: null, keys: { person: 'not-held', device: 'readable' }, recovery: [], confirmNeeded: false });
    expect(pending.deviceCode).toBe(deviceCode(pending.deviceId!));
    expect(pending.note).toMatch(/Paste this device's code/);

    await refused(a.authorise({ code: deviceCode(p.deviceId!) }), 'OWN_DEVICE');
    await refused(a.authorise({ code: 'hello' }), 'BAD_CODE');
    await refused(a.authorise({ code: `${pending.deviceCode!.slice(0, -1)}${pending.deviceCode!.endsWith('A') ? 'B' : 'A'}` }), 'BAD_CODE');
    // a device without the person key cannot authorise anything, itself included
    await refused(b.authorise({ code: pending.deviceCode! }), 'NO_PERSON_KEY');

    const fromP = await a.authorise({ code: pending.deviceCode!, label: 'Laptop' });
    expect(fromP.device).toMatchObject({ deviceId: pending.deviceId, status: 'authorised', thisDevice: false, label: 'Laptop' });
    const fromQ = await q.authorise({ code: pending.deviceCode! });
    const asP = { personId: p.personId! };

    // wrong device: a delegation for B's device does not authorise D
    await d.prepareDevice({});
    await refused(d.importDelegation({ code: fromP.delegationCode, ...asP }), 'WRONG_DEVICE');
    // a person-holding installation does not import delegations
    await refused(a.importDelegation({ code: fromP.delegationCode, ...asP }), 'NOT_A_DEVICE');
    await refused(b.importDelegation({ code: 'LDG1-nonsense', ...asP }), 'BAD_CODE');
    // forged: claims person P for B's device, signed by some other key
    const forgedBody = canonicalBytes({ v: 1, kind: 'device-delegation', personId: p.personId, deviceId: pending.deviceId, seq: 99, notBefore: Date.now(), notAfter: null });
    const forged: SignedStatement = { body: toB64url(forgedBody), signature: toB64url(signBytes(createDeviceKey(cryptoRandom).seed, SIGNING_DOMAINS.statement, forgedBody)) };
    await refused(b.importDelegation({ code: delegationCode({ delegation: forged, revocations: [] }), ...asP }), 'DELEGATION_INVALID');

    const imported = await b.importDelegation({ code: fromP.delegationCode, ...asP });
    // the display name beside the code is unsigned, so it is not taken into this device's profile
    expect(imported).toMatchObject({ state: 'ready', role: 'device', personId: p.personId, fingerprint: p.fingerprint, profile: { displayName: null } });
    expect(b.devices().devices).toEqual([expect.objectContaining({ deviceId: pending.deviceId, thisDevice: true, status: 'authorised' })]);
    // wrong person: B belongs to P now
    await refused(b.importDelegation({ code: fromQ.delegationCode, personId: other.personId! }), 'WRONG_PERSON');
    expect(other.personId).not.toBe(p.personId);

    // replay: P revokes B and authorises it again; the newer delegation is taken, the older one never again
    await a.revoke({ deviceId: pending.deviceId! });
    const again = await a.authorise({ code: pending.deviceCode! });
    expect((await b.importDelegation({ code: again.delegationCode, ...asP })).state).toBe('ready');
    await refused(b.importDelegation({ code: fromP.delegationCode, ...asP }), 'STALE_DELEGATION');
    await refused(b.importDelegation({ code: again.delegationCode, ...asP }), 'STALE_DELEGATION');
    expect(b.devices().devices[0]!.status).toBe('authorised');
    // the engine of B is handed B's key and P's delegation
    expect(await b.engineIdentity()).toMatchObject({ personId: p.personId, deviceId: pending.deviceId });
  });

  it('a delegation the person revoked is refused when the code shows the revocation', async () => {
    const aDir = dataDir();
    const a = service(aDir).s, e = service(dataDir()).s;
    const p = await a.create({ displayName: 'Person P' });
    const pending = await e.prepareDevice({});
    const first = await a.authorise({ code: pending.deviceCode! });
    await a.revoke({ deviceId: pending.deviceId! });
    // a later code from P carries the revocation; the first delegation inside such a code is refused as revoked
    const later = await a.authorise({ code: pending.deviceCode! });
    const read = readIdentityRecord(aDir);
    if (read.kind !== 'ok') throw new Error('no identity');
    const oldWithRevocation = delegationCode({ delegation: JSON.parse(Buffer.from(first.delegationCode.slice(5), 'base64url').toString()).delegation, revocations: read.record.revocations.map((r) => r.statement) });
    await refused(e.importDelegation({ code: oldWithRevocation, personId: p.personId! }), 'DELEGATION_REVOKED');
    await refused(e.previewDelegation({ code: oldWithRevocation }), 'DELEGATION_REVOKED');
    expect((await e.importDelegation({ code: later.delegationCode, personId: p.personId! })).state).toBe('ready');
  });
});

describe('identity: revocation', () => {
  it('signed, monotonic and kept here; revocationsSince gives what came after a counter; merging in any order agrees', async () => {
    const a = service(dataDir()).s;
    const made = await a.create({ displayName: 'Tester' });
    const one = createDeviceKey(cryptoRandom).deviceId, two = createDeviceKey(cryptoRandom).deviceId;
    await a.authorise({ code: deviceCode(one) });
    await a.authorise({ code: deviceCode(two) });
    const r1 = await a.revoke({ deviceId: one });
    const r2 = await a.revoke({ deviceId: two });
    expect(r2.revocationSeq).toBeGreaterThan(r1.revocationSeq);
    expect(r2.devices.revocationSeq).toBe(r2.revocationSeq);
    expect(a.revocationsSince(0).statements.map((x) => x.seq)).toEqual([r1.revocationSeq, r2.revocationSeq]);
    expect(a.revocationsSince(r1.revocationSeq)).toEqual({ counter: r2.revocationSeq, statements: [expect.objectContaining({ seq: r2.revocationSeq })] });
    expect(a.revocationsSince(r2.revocationSeq)).toEqual({ counter: r2.revocationSeq, statements: [] });
    // the engine is handed only the revocations above the counter it names
    expect((await a.engineIdentity()).revocations).toHaveLength(2);
    expect((await a.engineIdentity(r1.revocationSeq)).revocations).toEqual([a.revocationsSince(r1.revocationSeq).statements[0]!.statement]);
    await refused(a.revoke({ deviceId: one }), 'ALREADY_REVOKED');
    await refused(a.revoke({ deviceId: createDeviceKey(cryptoRandom).deviceId }), 'UNKNOWN_DEVICE');
    await refused(a.revoke({ deviceId: made.deviceId! }), 'OWN_DEVICE');
    // each statement is the person's own signature, and the state is the same whatever the order
    const bodies = a.revocationsSince(0).statements.map((x) => { const o = openStatement(x.statement, revocationBodySchema); if (!o.ok) throw new Error(o.detail); return o.body; });
    expect(bodies.every((b) => b.personId === made.personId)).toBe(true);
    const forward = bodies.reduce(mergeRevocation, EMPTY_REVOCATION), backward = [...bodies].reverse().reduce(mergeRevocation, EMPTY_REVOCATION);
    expect(forward).toEqual(backward);
    // authorising again after a revocation issues a newer delegation, which counts
    const back = await a.authorise({ code: deviceCode(one) });
    expect(back.device.status).toBe('authorised');
    const delegation = JSON.parse(Buffer.from(back.delegationCode.slice(5), 'base64url').toString()).delegation as SignedStatement;
    const opened = openStatement(delegation, delegationBodySchema);
    expect(opened.ok && opened.body.seq).toBeGreaterThan(r2.revocationSeq);
    expect(a.devices().devices[0]).toMatchObject({ deviceId: made.deviceId, thisDevice: true });
    expect(Object.fromEntries(a.devices().devices.map((d) => [d.deviceId, d.status]))).toEqual({ [made.deviceId!]: 'authorised', [one]: 'authorised', [two]: 'revoked' });
  });
});
