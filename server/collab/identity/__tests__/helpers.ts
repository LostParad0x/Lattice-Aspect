import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect } from 'vitest';
import { StandInProtector } from '../../../__tests__/fixtures/stand-in-protector.js';
import { keyFile, readIdentityRecord } from '../record.js';
import { IdentityError, IdentityService } from '../service.js';

/**
 * What the identity tests share (package 1D): temporary data folders removed after each test, a service on the secret
 * store's stand-in for DPAPI with a cheap backup cost, a byte-for-byte snapshot of a folder, and the shapes of a refusal
 * and of the confirm a replacing request carries.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

export function dataDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-identity-'));
  dirs.push(d);
  return d;
}

export const CHEAP = { logN: 14, r: 8, p: 1 };
export const PASS = 'correct horse battery staple';

export function service(dir: string, user = 'user-a', logs: string[] = [], protector: StandInProtector = new StandInProtector(user), now?: () => number) {
  return { s: new IdentityService({ dataDir: dir, protector, backupCost: CHEAP, log: (l) => logs.push(l), ...(now ? { now } : {}) }), protector };
}

/** Every file under a folder with a hash of its bytes, to tell whether anything at all changed. */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p).replace(/\\/g, '/')] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

export async function refused(p: Promise<unknown>, code: string): Promise<IdentityError> {
  const error = await p.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(IdentityError);
  expect((error as IdentityError).code).toBe(code);
  return error as IdentityError;
}

/** The confirm a replacing request carries: the person and device the page was shown, and for `blocked` its entry (third fix pass). */
export const shown = (s: { personId: string | null; deviceId: string | null; blocked?: { entry: string } }) => ({ personId: s.personId, deviceId: s.deviceId, ...(s.blocked ? { blocked: s.blocked.entry } : {}) });

/** Makes one key file unreadable for user-a, as a reset leaves it: the same file shape, protected by another "Windows user". */
export async function makeUnreadable(dir: string, kind: 'person' | 'device'): Promise<void> {
  const file = path.join(dir, keyFile(kind, keyNumber(dir, kind)));
  fs.writeFileSync(file, JSON.stringify({ version: 1, protector: 'memory-test', cipher: await new StandInProtector('user-b').protect('lattice-something-else'), savedAt: new Date().toISOString() }));
}

export function keyNumber(dir: string, kind: 'person' | 'device'): number {
  const read = readIdentityRecord(dir);
  if (read.kind !== 'ok') throw new Error('no identity');
  return kind === 'person' ? read.record.keys.person! : read.record.keys.device;
}

/** The cipher text a key file holds, to make a stand-in fail on that key alone. */
export const cipherOf = (dir: string, kind: 'person' | 'device'): string => JSON.parse(fs.readFileSync(path.join(dir, keyFile(kind, keyNumber(dir, kind))), 'utf8')).cipher;
