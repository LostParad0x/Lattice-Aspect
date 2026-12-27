import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StandInProtector } from '../../../__tests__/fixtures/stand-in-protector.js';
import type { IdentityStatus } from '../../../../shared/collab/identity-api.js';
import { IDENTITY_FILE, READ_FAILURE_TABLE, classifyReadError, keyFile, type FailureRow, type PageSees, type ReadFailure } from '../record.js';
import { IDENTITY_BLOCKED_AFTER, IdentityError, IdentityService } from '../service.js';
import { CHEAP, cipherOf, dataDir, keyNumber, makeUnreadable, refused, shown } from './helpers.js';

/**
 * The read failure table (third fix pass, record.ts READ_FAILURE_TABLE), driven row by row: for each way a read can fail
 * and each file it can happen to (the identity file, the person key file, the device key file), what the page sees at
 * once and after the bound, that nothing that might pass outlasts the bound, that every state has a way forward, and
 * that a state which might be fine allows nothing destructive. Faults are spies on node:fs for the one file, removed
 * after each test, or the secret store's stand-in for DPAPI.
 */
afterEach(() => { vi.restoreAllMocks(); });

const slashes = (p: unknown) => String(p).replace(/\\/g, '/');
/** The real read, taken before any spy, so a snapshot sees the files the fault hides from the service. */
const realRead = fs.readFileSync.bind(fs);
const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[slashes(path.relative(dir, p))] = (realRead(p) as Buffer).toString('base64');
    }
  };
  walk(dir);
  return out;
};

/** A stand-in that fails, as Windows not answering does, for chosen ciphers only. */
class Flaky extends StandInProtector {
  failing = new Set<string>();
  override unprotect(cipher: string): Promise<string> {
    if (!this.failing.has(cipher)) return super.unprotect(cipher);
    this.calls.unprotect += 1;
    return Promise.reject(Object.assign(new Error('Windows did not answer in time while protecting the secret.'), { code: 'UNAVAILABLE', transient: true }));
  }
}

type Target = 'identity' | 'person' | 'device';
const make = (dir: string, protector: StandInProtector = new StandInProtector('user-a'), now?: () => number) =>
  new IdentityService({ dataDir: dir, protector, backupCost: CHEAP, log: () => undefined, ...(now ? { now } : {}) });

/** Puts one row's failure on one file of the identity set up in `dir`; returns the protector the service under test uses. */
async function inject(failure: ReadFailure, target: Target, dir: string): Promise<StandInProtector> {
  const protector = new Flaky('user-a');
  const rel = target === 'identity' ? IDENTITY_FILE : keyFile(target, keyNumber(dir, target));
  const abs = path.join(dir, rel);
  const failRead = (code: string) => {
    const real = fs.readFileSync.bind(fs);
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (slashes(p).endsWith(rel)) throw Object.assign(new Error(`${code}: the stand-in refused`), { code });
      return (real as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync);
  };
  switch (failure) {
    case 'missing': fs.rmSync(abs); break;
    case 'held': failRead('EBUSY'); break;
    case 'denied': failRead('EPERM'); break;
    case 'io': failRead('EIO'); break;
    case 'not-a-file': fs.rmSync(abs); fs.mkdirSync(abs); break;
    case 'damaged': fs.writeFileSync(abs, 'not json at all'); break;
    case 'unanswered': protector.failing.add(cipherOf(dir, target as 'person' | 'device')); break;
    case 'decrypt-refused': await makeUnreadable(dir, target as 'person' | 'device'); break;
    case 'mismatch': {
      // a key file of the same kind from another identity, readable by this Windows user, in this one's place
      const other = dataDir();
      await make(other).create({ displayName: 'Someone else' });
      fs.copyFileSync(path.join(other, keyFile(target as 'person' | 'device', keyNumber(other, target as 'person' | 'device'))), abs);
      break;
    }
  }
  return protector;
}

/** What the page sees for the target: the state for the identity file, the key's state for a key file, or BUSY. */
async function sees(s: IdentityService, target: Target): Promise<{ page: PageSees; status: IdentityStatus | null }> {
  try {
    const status = await s.status();
    return { page: (target === 'identity' ? status.state : status.keys![target]) as PageSees, status };
  } catch (error) {
    if (error instanceof IdentityError && error.code === 'BUSY') return { page: 'BUSY', status: null };
    throw error;
  }
}

describe('the read failure table: its shape and its classifier', () => {
  it('a retried row is BUSY at once and has an after-bound state; a row decided at once has none', () => {
    for (const [failure, row] of Object.entries(READ_FAILURE_TABLE) as Array<[ReadFailure, FailureRow]>) {
      for (const file of [row.identity, row.key]) {
        if (!file) continue;
        expect([failure, file.atOnce === 'BUSY', file.afterBound !== null]).toEqual([failure, row.retried, row.retried]);
        if (row.retried) expect([failure, file.afterBound]).not.toEqual([failure, 'BUSY']);
      }
      expect([failure, row.afterBound !== null]).toEqual([failure, row.retried]);
    }
  });

  it('one classifier for every code a stat, open or read gives', () => {
    const want: Record<string, string> = {
      ENOENT: 'missing', EBUSY: 'held', EAGAIN: 'held', EWOULDBLOCK: 'held', EMFILE: 'held', ENFILE: 'held', ETIMEDOUT: 'held', EINTR: 'held',
      EPERM: 'denied', EACCES: 'denied', EISDIR: 'not-a-file', ENOTDIR: 'not-a-file', EIO: 'io', ENXIO: 'io', ELOOP: 'io', SOMETHING_NEW: 'io',
    };
    for (const [code, failure] of Object.entries(want)) expect([code, classifyReadError(code)]).toEqual([code, failure]);
  });
});

describe('the read failure table, row by row, for the identity file and both key files', () => {
  for (const [failure, row] of Object.entries(READ_FAILURE_TABLE) as Array<[ReadFailure, FailureRow]>) {
    for (const target of ['identity', 'person', 'device'] as const) {
      const expected = target === 'identity' ? row.identity : row.key;
      if (!expected) continue;
      const settles = row.retried ? expected.afterBound! : expected.atOnce;
      const file = target === 'identity' ? 'the identity file' : `the ${target} key file`;
      it(`${failure} on ${file}: ${expected.atOnce} at once, ${settles} after the bound, with a way forward`, async () => {
        const dir = dataDir();
        const made = await make(dir).create({ displayName: 'Tester' });
        const protector = await inject(failure, target, dir);
        const clock = { t: 0 };
        const s = make(dir, protector, () => clock.t);
        expect((await sees(s, target)).page).toBe(expected.atOnce);
        if (expected.atOnce === 'BUSY') {
          // within the bound nothing destructive runs, and nothing is written
          const before = snapshot(dir);
          await refused(s.fresh({ displayName: 'New', confirm: shown(made) }), 'BUSY');
          expect(snapshot(dir)).toEqual(before);
        }
        for (let i = 0; i < IDENTITY_BLOCKED_AFTER.reads; i++) { await s.status().catch(() => undefined); clock.t += IDENTITY_BLOCKED_AFTER.ms; }
        const after = await sees(s, target);
        expect(after.page).toBe(settles);
        // nothing that might pass lasts past the bound
        expect(after.page).not.toBe('BUSY');
        const status = after.status!;
        if (status.state === 'none') {
          expect((await s.create({ displayName: 'New' })).state).toBe('ready');
        } else if (status.state === 'held') {
          // a file that may be fine: only looking again, and every replacement refused with nothing written
          expect(status.recovery).toEqual(['retry']);
          expect(status.problems?.length).toBeGreaterThan(0);
          const before = snapshot(dir);
          await refused(s.fresh({ displayName: 'New', confirm: shown(made) }), 'BUSY');
          await refused(s.prepareDevice({ confirm: shown(made) }), 'BUSY');
          expect(snapshot(dir)).toEqual(before);
        } else {
          // a verdict or a lasting refusal: the confirmed recovery routes are open, and one of them works
          expect(status.recovery).toEqual(expect.arrayContaining(['restore', 'fresh']));
          expect(status.confirmNeeded).toBe(true);
          expect(status.problems?.[0]).toMatchObject({ path: expect.stringMatching(/^collab\/identity\//) });
          await refused(s.fresh({ displayName: 'New' }), 'CONFIRM_REQUIRED');
          const fresh = await s.fresh({ displayName: 'New', confirm: shown(status) });
          expect(fresh.state).toBe('ready');
        }
      });
    }
  }
});
