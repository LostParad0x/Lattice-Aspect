import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StandInProtector } from '../../../__tests__/fixtures/stand-in-protector.js';
import { identityCreateSchema, identityProfileSchema } from '../../../../shared/collab/identity-api.js';
import { delegationBodySchema, revocationBodySchema } from '../../../../shared/collab/protocol.js';
import { RESTORE_JUMP, openStatement } from '../../core/identity.js';
import { delegationCode, personFingerprint } from '../codes.js';
import { IDENTITY_FILE, readIdentityRecord } from '../record.js';
import { PASS, cipherOf, dataDir, makeUnreadable, refused, service, shown, snapshot } from './helpers.js';

/**
 * The identity service's fix pass (2026-11-22), one describe per review item; each test failed on the code before its
 * fix. The stand-in for DPAPI is the secret store's own; file system faults are made with spies on node:fs that touch
 * only the identity folder and are removed after each test.
 */
afterEach(() => { vi.restoreAllMocks(); });

const identityPath = (p: unknown) => String(p).replace(/\\/g, '/');

/** A stand-in that fails, as Windows not answering does, for chosen ciphers only. */
class Flaky extends StandInProtector {
  failing = new Set<string>();
  override unprotect(cipher: string): Promise<string> {
    if (!this.failing.has(cipher)) return super.unprotect(cipher);
    this.calls.unprotect += 1;
    return Promise.reject(Object.assign(new Error('Windows did not answer in time while protecting the secret.'), { code: 'UNAVAILABLE', transient: true }));
  }
}

describe('fix M1: a passing failure is never taken for a lost identity, and replacing needs the identity shown', () => {
  it('a decrypt Windows did not answer is BUSY, not unreadable, is not held, and blocks a replacement; the next read finds the identity', async () => {
    const dir = dataDir();
    const made = await service(dir).s.create({ displayName: 'Tester' });
    const flaky = new StandInProtector('user-a');
    flaky.transient = 4;
    const { s } = service(dir, 'user-a', [], flaky);
    const before = snapshot(dir);
    await refused(s.status(), 'BUSY');
    flaky.transient = 4;
    await refused(s.fresh({ displayName: 'Lost' }), 'BUSY');
    expect(snapshot(dir)).toEqual(before);
    expect(await s.status()).toMatchObject({ state: 'ready', personId: made.personId });
    await refused(s.fresh({ displayName: 'Lost' }), 'CONFIRM_REQUIRED');
  });

  it('an identity file Windows holds open is BUSY, not damaged, is read again next time, and blocks every change', async () => {
    const dir = dataDir();
    const made = await service(dir).s.create({ displayName: 'Tester' });
    const before = snapshot(dir);
    const real = fs.readFileSync.bind(fs);
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (identityPath(file).endsWith(IDENTITY_FILE)) throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
      return (real as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);
    const { s } = service(dir);
    await refused(s.status(), 'BUSY');
    await refused(s.fresh({ displayName: 'Lost' }), 'BUSY');
    await refused(s.fresh({ displayName: 'Lost', confirm: { personId: null, deviceId: null } }), 'BUSY');
    await refused(s.prepareDevice({}), 'BUSY');
    await refused(Promise.resolve().then(() => s.devices()), 'BUSY');
    spy.mockRestore();
    expect(snapshot(dir)).toEqual(before);
    expect(await s.status()).toMatchObject({ state: 'ready', personId: made.personId });
    // and replaced on purpose, the person is retired before anything else moves
    const fresh = await s.fresh({ displayName: 'New', confirm: shown(made) });
    expect(fresh.retired).toEqual([expect.objectContaining({ personId: made.personId, deviceId: made.deviceId, reason: 'fresh' })]);
  });

  it('replacing needs confirm naming the person and device on disk, in every state but none and a pending device', async () => {
    // unreadable
    const dir = dataDir();
    const made = await service(dir).s.create({ displayName: 'Tester' });
    const reset = service(dir, 'user-b').s;
    expect((await reset.status()).confirmNeeded).toBe(true);
    const before = snapshot(dir);
    await refused(reset.fresh({ displayName: 'New' }), 'CONFIRM_REQUIRED');
    await refused(reset.fresh({ displayName: 'New', confirm: { personId: null, deviceId: made.deviceId } }), 'CONFIRM_REQUIRED');
    await refused(reset.prepareDevice({ confirm: { personId: made.personId, deviceId: null } }), 'CONFIRM_REQUIRED');
    expect(snapshot(dir)).toEqual(before);
    expect((await reset.fresh({ displayName: 'New', confirm: shown(made) })).retired[0]).toMatchObject({ personId: made.personId });

    // partial: a new device key needs confirm too
    const p = dataDir();
    const madeP = await service(p).s.create({ displayName: 'Tester' });
    await makeUnreadable(p, 'device');
    const partial = service(p).s;
    await refused(partial.recoverDevice({}), 'CONFIRM_REQUIRED');
    expect((await partial.recoverDevice({ confirm: shown(madeP) })).status.state).toBe('ready');

    // a device holding a delegation needs it; a pending device does not
    const a = service(dataDir()).s, b = service(dataDir()).s;
    const person = await a.create({ displayName: 'Person' });
    const pending = await b.prepareDevice({});
    expect((await b.prepareDevice({})).confirmNeeded).toBe(false);
    const again = await b.status();
    const given = await a.authorise({ code: again.deviceCode! });
    const bound = await b.importDelegation({ code: given.delegationCode, personId: person.personId! });
    expect(bound.confirmNeeded).toBe(true);
    await refused(b.prepareDevice({}), 'CONFIRM_REQUIRED');
    await refused(b.fresh({ displayName: 'x' }), 'CONFIRM_REQUIRED');
    expect(pending.deviceId).not.toBe(again.deviceId);
    expect((await b.prepareDevice({ confirm: shown(bound) })).retired[0]).toMatchObject({ personId: person.personId, reason: 'prepare-device' });

    // nothing set up: a restore needs no confirm
    const backup = await a.backup(PASS);
    expect((await service(dataDir()).s.restore({ file: backup.bytes, passphrase: PASS })).status.state).toBe('ready');
  });

  it('a damaged file shows what it still names, needs that in confirm, and retires that person before anything moves', async () => {
    const dir = dataDir();
    const made = await service(dir).s.create({ displayName: 'Tester' });
    const raw = JSON.parse(fs.readFileSync(path.join(dir, IDENTITY_FILE), 'utf8'));
    fs.writeFileSync(path.join(dir, IDENTITY_FILE), JSON.stringify({ ...raw, role: 'something else' }));
    const s = service(dir).s;
    const status = await s.status();
    expect(status).toMatchObject({ state: 'unreadable', personId: made.personId, deviceId: made.deviceId, fingerprint: made.fingerprint, confirmNeeded: true });
    await refused(s.fresh({ displayName: 'New', confirm: { personId: null, deviceId: null } }), 'CONFIRM_REQUIRED');
    const fresh = await s.fresh({ displayName: 'New', confirm: shown(status) });
    expect(fresh.retired).toEqual([expect.objectContaining({ personId: made.personId, deviceId: made.deviceId, reason: 'fresh' })]);
  });

  it('a new device key is never made over a working key that Windows did not answer for', async () => {
    const dir = dataDir();
    const made = await service(dir).s.create({ displayName: 'Tester' });
    const flaky = new Flaky('user-a');
    flaky.failing.add(cipherOf(dir, 'device'));
    const s = service(dir, 'user-a', [], flaky).s;
    const before = snapshot(dir);
    await refused(s.status(), 'BUSY');
    await refused(s.recoverDevice({ confirm: shown(made) }), 'BUSY');
    expect(snapshot(dir)).toEqual(before);
    flaky.failing.clear();
    expect((await s.status()).state).toBe('ready');
    await refused(s.recoverDevice({ confirm: shown(made) }), 'NOT_RECOVERABLE');
  });

  it('the restore floor is the core\'s, recorded from the statements it signed, with no second jump', async () => {
    const T = 1_800_000_000_000, now = () => T;
    const dir = dataDir();
    const a = service(dir, 'user-a', [], new StandInProtector('user-a'), now).s;
    const made = await a.create({ displayName: 'Tester' });
    const backup = await a.backup(PASS);
    const reset = service(dir, 'user-b', [], new StandInProtector('user-b'), now).s;
    await reset.restore({ file: backup.bytes, passphrase: PASS, confirm: shown(made) });
    const read = readIdentityRecord(dir);
    if (read.kind !== 'ok') throw new Error('no identity');
    const floor = read.record.revocations.at(-1)!, own = read.record.issued.at(-1)!;
    // max(knownSeq + 2^32, now) + 2, with knownSeq 1 here, so the clock wins
    expect(Math.max(1 + RESTORE_JUMP, T) + 2).toBe(T + 2);
    expect([floor.floorSeq, own.seq, read.record.nextSeq]).toEqual([T + 2, T + 2, T + 3]);
    const body = openStatement(floor.statement, revocationBodySchema), delegation = openStatement(own.statement, delegationBodySchema);
    expect(body.ok && [body.body.seq, body.body.floorSeq]).toEqual([floor.seq, floor.floorSeq]);
    expect(delegation.ok && delegation.body.seq).toBe(own.seq);
    // every recorded sequence is the one inside its signed statement, and the devices list shows those
    for (const r of read.record.revocations) { const o = openStatement(r.statement, revocationBodySchema); expect(o.ok && [o.body.seq, o.body.floorSeq, o.body.devices]).toEqual([r.seq, r.floorSeq, r.devices]); }
    for (const i of read.record.issued) { const o = openStatement(i.statement, delegationBodySchema); expect(o.ok && [o.body.seq, o.body.deviceId]).toEqual([i.seq, i.deviceId]); }
    expect(reset.devices().devices.find((d) => d.thisDevice)!.delegationSeq).toBe(T + 2);
    expect(reset.devices().revocationSeq).toBe(floor.seq);
    // a project that has seen any sequence below the floor revocation is handed it
    for (const n of [0, 1, 2, 3, 1 + 2 ** 20, RESTORE_JUMP, T, floor.seq - 1]) expect([n, reset.revocationsSince(n).statements.map((x) => x.seq)]).toEqual([n, [floor.seq]]);
    expect(reset.revocationsSince(floor.seq).statements).toEqual([]);
  });
});

/**
 * The floor a restore elsewhere signs (package 2D's fix pass): this person's key restored from a backup in another data
 * folder, at `at`, gives a revocation statement with the restore's floor, signed by the person, as a host would carry it.
 */
async function floorFromRestore(s: ReturnType<typeof service>['s'], at: number) {
  const backup = await s.backup(PASS);
  const elsewhere = dataDir();
  await service(elsewhere, 'user-b', [], new StandInProtector('user-b'), () => at).s.restore({ file: backup.bytes, passphrase: PASS });
  const read = readIdentityRecord(elsewhere);
  if (read.kind !== 'ok') throw new Error('no identity');
  return read.record.revocations.at(-1)!;
}

describe('the floor seam: raiseFloor re-issues above a host\'s floor with the core\'s function (package 2D)', () => {
  it('raiseFloor believes only a floor the person signed, within reach, and needs the person\'s confirmation; a refusal changes nothing', async () => {
    const T = 1_800_000_000_000, now = () => T;
    const someone = service(dataDir(), 'user-a', [], new StandInProtector('user-a'), now).s;
    const someoneMade = await someone.create({ displayName: 'Someone' });
    const othersFloor = await floorFromRestore(someone, T);
    const dir = dataDir(), s = service(dir, 'user-a', [], new StandInProtector('user-a'), now).s;
    await refused(s.raiseFloor({ statement: othersFloor.statement }), 'NOT_SET_UP');
    const made = await s.create({ displayName: 'Tester' });
    const floor = await floorFromRestore(s, T);
    // a floor three restore jumps past the clock: further than any restore of this identity could put it
    const tooFar = await floorFromRestore(s, T + 3 * RESTORE_JUMP);
    const before = snapshot(dir);
    // another person's statement, and a statement beyond reach: refused whatever the confirmation
    await refused(s.raiseFloor({ statement: othersFloor.statement, confirm: shown(made) }), 'BAD_REQUEST');
    await refused(s.checkFloor(othersFloor.statement), 'BAD_REQUEST');
    await refused(s.raiseFloor({ statement: tooFar.statement, confirm: shown(made) }), 'BAD_REQUEST');
    // the person's own floor, but not confirmed, or confirmed for someone else
    await refused(s.raiseFloor({ statement: floor.statement }), 'CONFIRM_REQUIRED');
    await refused(s.raiseFloor({ statement: floor.statement, confirm: { personId: made.personId, deviceId: someoneMade.deviceId } }), 'CONFIRM_REQUIRED');
    expect(snapshot(dir)).toEqual(before);
    const device = service(dataDir()).s;
    await device.prepareDevice({});
    await refused(device.raiseFloor({ statement: floor.statement, confirm: shown(made) }), 'NO_PERSON_KEY');
  });

  it('raiseFloor re-issues the floor and this device\'s delegation above the floor in the signed statement, recording the signed sequences', async () => {
    const T = 1_800_000_000_000, now = () => T;
    const dir = dataDir(), s = service(dir, 'user-a', [], new StandInProtector('user-a'), now).s;
    const made = await s.create({ displayName: 'Tester' });
    const named = await floorFromRestore(s, T);
    // what the page shows first: the verified number and the devices it would leave unauthorised; nothing changes yet
    const before = snapshot(dir);
    const preview = await s.checkFloor(named.statement);
    expect(preview).toMatchObject({ floor: named.floorSeq, satisfied: false, personId: made.personId, deviceId: made.deviceId, devicesVoided: [] });
    expect(snapshot(dir)).toEqual(before);
    const status = await s.raiseFloor({ statement: named.statement, confirm: preview.confirm! });
    const read = readIdentityRecord(dir);
    if (read.kind !== 'ok') throw new Error('no identity');
    const floor = read.record.revocations.at(-1)!;
    expect(floor.floorSeq).toBeGreaterThan(named.floorSeq);
    // the sequences recorded are the ones in the signed statements
    expect(openStatement(floor.statement, revocationBodySchema)).toMatchObject({ ok: true, body: { seq: floor.seq, floorSeq: floor.floorSeq } });
    const delegation = openStatement(read.record.delegation!, delegationBodySchema);
    if (!delegation.ok) throw new Error('no delegation');
    expect(delegation.body.seq).toBeGreaterThanOrEqual(floor.floorSeq);
    expect(read.record.nextSeq).toBeGreaterThan(delegation.body.seq);
    expect(s.devices().devices.find((d) => d.thisDevice)).toMatchObject({ deviceId: status.deviceId, status: 'authorised', delegationSeq: delegation.body.seq });
    // what the engine is handed next, and what a project is sent, are the re-issued statements
    expect((await s.engineIdentity()).delegation).toEqual(read.record.delegation);
    expect(s.revocationsSince(named.floorSeq).statements.map((x) => x.seq)).toEqual([floor.seq]);
    // the same statement again is already met (second fix pass: before, it raised another 2^32 each time)
    const kept = snapshot(dir);
    await refused(s.raiseFloor({ statement: named.statement, confirm: preview.confirm! }), 'ALREADY_ABOVE');
    expect(snapshot(dir)).toEqual(kept);
  });
});

describe('fix 2: an import shows who issued the delegation first, and binds only to the person accepted', () => {
  it('the preview gives the person and their comparison code and keeps nothing; the import needs that person; the unsigned name stays out of the profile', async () => {
    const a = service(dataDir()).s, q = service(dataDir()).s, bDir = dataDir(), b = service(bDir).s;
    const p = await a.create({ displayName: 'Person P' });
    const other = await q.create({ displayName: 'Person Q' });
    const pending = await b.prepareDevice({});
    const given = await a.authorise({ code: pending.deviceCode! });
    const before = snapshot(bDir);
    const preview = await b.previewDelegation({ code: given.delegationCode });
    expect(preview).toEqual({ personId: p.personId, fingerprint: p.fingerprint, deviceId: pending.deviceId, delegationSeq: 2, offeredName: 'Person P' });
    expect(preview.fingerprint).toBe(personFingerprint(p.personId!));
    expect(personFingerprint(other.personId!)).not.toBe(preview.fingerprint);
    expect(snapshot(bDir)).toEqual(before);
    expect((await b.status()).state).toBe('pending');
    await refused(b.importDelegation({ code: given.delegationCode, personId: other.personId! }), 'WRONG_PERSON');
    expect(snapshot(bDir)).toEqual(before);
    const bound = await b.importDelegation({ code: given.delegationCode, personId: p.personId! });
    expect(bound).toMatchObject({ state: 'ready', personId: p.personId, fingerprint: p.fingerprint, profile: { displayName: null } });
  });

  it('an offered name with characters that reorder text is not shown at all', async () => {
    const a = service(dataDir()).s, b = service(dataDir()).s;
    await a.create({ displayName: 'Person P' });
    const pending = await b.prepareDevice({});
    const given = await a.authorise({ code: pending.deviceCode! });
    const content = JSON.parse(Buffer.from(given.delegationCode.slice(5), 'base64url').toString());
    const spoofed = delegationCode({ delegation: content.delegation, revocations: [], displayName: `Person ${String.fromCodePoint(0x202e)}P` });
    expect((await b.previewDelegation({ code: spoofed })).offeredName).toBeNull();
  });
});

describe('fix 3: names refuse control characters, text reordering and invisible-only names', () => {
  const ok = (displayName: string) => identityCreateSchema.safeParse({ displayName }).success;
  it('refused: control characters, line breaks, bidi controls, a broken surrogate and names with nothing visible', () => {
    const cp = (n: number) => String.fromCodePoint(n);
    const bad = [`Bob${cp(0x202e)}evil`, `x${cp(0x2066)}y`, `x${cp(0x200f)}`, cp(0x200b), ` ${cp(0x200b)} ${cp(0xfeff)}`, cp(0x3164), 'tab\there', 'line\nbreak', `nul${cp(0)}`, `${String.fromCharCode(0xd800)}x`, `x${cp(0x2028)}y`];
    for (const name of bad) expect([JSON.stringify(name), ok(name)]).toEqual([JSON.stringify(name), false]);
    expect(identityProfileSchema.safeParse({ deviceLabel: `Laptop${cp(0x202e)}` }).success).toBe(false);
  });

  it('kept: NFC and up to 120 code points even when each takes two UTF-16 units (a zero-width character inside a name is refused since the second fix pass)', () => {
    const cp = (n: number) => String.fromCodePoint(n);
    expect(identityCreateSchema.parse({ displayName: `Cafe${cp(0x301)}` }).displayName).toBe(`Caf${cp(0xe9)}`);
    expect(ok(`Bo${cp(0x200b)}b`)).toBe(false);
    expect(ok(cp(0x1f600).repeat(120))).toBe(true);
    expect(ok(cp(0x1f600).repeat(121))).toBe(false);
    expect(identityCreateSchema.parse({ displayName: '  Tester  ' }).displayName).toBe('Tester');
  });
});

describe('fix 4: an avatar is an attachment id, never a path or an address', () => {
  it('paths and addresses are refused; an attachment id is kept', () => {
    for (const avatar of ['C:/Windows/win.ini', '../../page.key', 'http://example.com/a.png', 'file:///c:/x', 'attachment:avatar-1', 'a0123456789abcdeF']) {
      expect([avatar, identityProfileSchema.safeParse({ avatar }).success]).toEqual([avatar, false]);
    }
    expect(identityProfileSchema.safeParse({ avatar: 'a0123456789abcdef' }).success).toBe(true);
    expect(identityProfileSchema.safeParse({ avatar: null }).success).toBe(true);
  });
});

describe('fix 6: a key file is never written over', () => {
  // a pending device is replaced without confirm (before the fix and after), so these reach the key file write itself
  it('an identity folder that cannot be listed is BUSY, and the live key file is untouched', async () => {
    const dir = dataDir();
    const pending = await service(dir).s.prepareDevice({});
    const before = snapshot(dir);
    const real = fs.readdirSync.bind(fs);
    vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (identityPath(p).endsWith('collab/identity')) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      return (real as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readdirSync);
    const s = service(dir).s;
    await refused(s.prepareDevice({}), 'BUSY');
    vi.restoreAllMocks();
    expect(snapshot(dir)).toEqual(before);
    expect(await service(dir).s.status()).toMatchObject({ state: 'pending', deviceId: pending.deviceId });
  });

  it('a listing that misses files never hands out a number in use, and an existing file is never written over', async () => {
    const dir = dataDir();
    const pending = await service(dir).s.prepareDevice({});
    // a file already at the next number, which a stale listing does not show
    fs.writeFileSync(path.join(dir, 'collab', 'identity', 'device-key.2.json'), 'kept as it is');
    const before = snapshot(dir);
    const real = fs.readdirSync.bind(fs);
    vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => (identityPath(p).endsWith('collab/identity') ? [] : (real as (...a: unknown[]) => unknown)(p, ...rest))) as typeof fs.readdirSync);
    const s = service(dir).s;
    await refused(s.prepareDevice({}), 'KEY_FILE_EXISTS');
    vi.restoreAllMocks();
    expect(snapshot(dir)).toEqual(before);
    expect(await service(dir).s.status()).toMatchObject({ state: 'pending', deviceId: pending.deviceId });
  });
});
