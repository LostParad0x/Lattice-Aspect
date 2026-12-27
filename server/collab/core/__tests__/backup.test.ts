import { createDecipheriv, scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BACKUP_COST, IDENTITY_BACKUP_VERSION, decodeIdentityBackup, encodeIdentityBackup } from '../backup.js';
import { createPersonKey } from '../identity.js';
import { seededRandom } from './fixtures.js';

// The identity backup (architecture record decision 7): scrypt and AES-256-GCM from node:crypto, a versioned file, the
// header authenticated. A low scrypt cost keeps the tests fast; the default is checked separately.
const random = seededRandom('backup');
const FAST = { logN: 14, r: 8, p: 1 };
const person = createPersonKey(random);
const PASS = 'correct horse battery staple';

describe('identity backup', () => {
  it('round-trips the person key, the statement sequence and the label', () => {
    const file = encodeIdentityBackup({ person, seq: 7, label: 'Laptop backup' }, PASS, random, FAST);
    const opened = decodeIdentityBackup(file, PASS);
    expect(opened).toMatchObject({ ok: true, seq: 7, label: 'Laptop backup' });
    if (!opened.ok) throw new Error('not opened');
    expect(opened.person.personId).toBe(person.personId);
    expect(opened.person.seed).toEqual(person.seed);
    // a passphrase typed in another Unicode form opens it too
    const accented = 'café passphrase';
    const file2 = encodeIdentityBackup({ person, seq: 1 }, accented.normalize('NFC'), random, FAST);
    expect(decodeIdentityBackup(file2, accented.normalize('NFD')).ok).toBe(true);
  });

  it('uses a fresh salt and nonce each time', () => {
    const a = encodeIdentityBackup({ person, seq: 1 }, PASS, random, FAST), b = encodeIdentityBackup({ person, seq: 1 }, PASS, random, FAST);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  it('refuses a wrong passphrase', () => {
    const file = encodeIdentityBackup({ person, seq: 1 }, PASS, random, FAST);
    expect(decodeIdentityBackup(file, 'Correct horse battery staple')).toMatchObject({ ok: false, code: 'wrong-passphrase' });
  });

  it('detects a changed byte anywhere: header, ciphertext or tag', () => {
    const file = encodeIdentityBackup({ person, seq: 1 }, PASS, random, FAST);
    const flip = (at: number) => { const copy = new Uint8Array(file); copy[at] = copy[at]! ^ 0x01; return copy; };
    expect(decodeIdentityBackup(flip(16), PASS)).toMatchObject({ ok: false, code: 'unsupported' });
    expect(decodeIdentityBackup(flip(30), PASS)).toMatchObject({ ok: false, code: 'wrong-passphrase' });
    expect(decodeIdentityBackup(flip(60), PASS)).toMatchObject({ ok: false, code: 'wrong-passphrase' });
    expect(decodeIdentityBackup(flip(file.length - 30), PASS)).toMatchObject({ ok: false, code: 'tampered' });
    expect(decodeIdentityBackup(flip(file.length - 1), PASS)).toMatchObject({ ok: false, code: 'tampered' });
    expect(decodeIdentityBackup(file.subarray(0, file.length - 20), PASS)).toMatchObject({ ok: false });
    expect(decodeIdentityBackup(random(200), PASS)).toMatchObject({ ok: false, code: 'malformed' });
  });

  it('refuses a file asking for key derivation costs outside the bounds, without running them', () => {
    const file = new Uint8Array(encodeIdentityBackup({ person, seq: 1 }, PASS, random, FAST));
    file[18] = 30;
    const started = performance.now();
    expect(decodeIdentityBackup(file, PASS)).toMatchObject({ ok: false, code: 'malformed' });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(() => encodeIdentityBackup({ person, seq: 1 }, PASS, random, { logN: 10, r: 8, p: 1 })).toThrow();
    expect(() => encodeIdentityBackup({ person, seq: 1 }, '', random, FAST)).toThrow();
  });

  it('holds the person key and nothing else: no device key, no provider token', () => {
    const file = encodeIdentityBackup({ person, seq: 3 }, PASS, random, FAST);
    // decrypt by the documented format, without the module, to see exactly what the file holds
    expect(Buffer.from(file.subarray(0, 16)).toString()).toBe('LATTICE-IDENTITY');
    expect(file[16]).toBe(IDENTITY_BACKUP_VERSION);
    const salt = file.subarray(21, 37), nonce = file.subarray(37, 49), header = file.subarray(0, 81);
    const key = scryptSync(PASS, salt, 64, { N: 2 ** file[18]!, r: file[19]!, p: file[20]!, maxmem: 64 * 1024 * 1024 }).subarray(0, 32);
    const d = createDecipheriv('aes-256-gcm', key, nonce);
    d.setAAD(header);
    d.setAuthTag(file.subarray(file.length - 16));
    const plain = JSON.parse(Buffer.concat([d.update(file.subarray(81, file.length - 16)), d.final()]).toString('utf8'));
    expect(Object.keys(plain).sort()).toEqual(['kind', 'personId', 'seed', 'seq', 'v']);
    expect(plain).toMatchObject({ v: 1, kind: 'person-identity', personId: person.personId, seq: 3 });
  });

  it("defaults to OWASP's scrypt baseline", () => {
    expect(BACKUP_COST).toEqual({ logN: 17, r: 8, p: 1 });
  });
});
