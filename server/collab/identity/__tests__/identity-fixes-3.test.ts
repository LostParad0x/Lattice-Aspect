import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StandInProtector } from '../../../__tests__/fixtures/stand-in-protector.js';
import { identityCreateSchema } from '../../../../shared/collab/identity-api.js';
import { provideIdentity, reportFloorTooLow } from '../../binding/service-side.js';
import { cryptoRandom } from '../../core/identity.js';
import { IDENTITY_FILE, keyFile, readIdentityRecord } from '../record.js';
import { IDENTITY_BLOCKED_AFTER, IdentityService } from '../service.js';
import { CHEAP, PASS, dataDir, keyNumber, refused, service, shown, snapshot } from './helpers.js';

/**
 * The identity service's third fix pass (2026-11-22), one describe per item of the third review. Each test was run
 * against the source files as they were before the fix and failed there (docs/collab/progress/1D.md, "Third fix pass").
 * File system faults are spies on node:fs that touch only the named files and are removed after each test; DPAPI is the
 * secret store's own stand-in; time is a stand-in clock, so the bound is crossed without waiting.
 */
afterEach(() => { vi.restoreAllMocks(); });

const slashes = (p: unknown) => String(p).replace(/\\/g, '/');
const cp = (...n: number[]) => String.fromCodePoint(...n);
/** A fault as Node gives it: the code, the call, and the absolute path in the message, as real errors carry it. */
const fault = (code: string, p = '', syscall = 'open') => Object.assign(new Error(`${code}: the stand-in refused, ${syscall} '${p}'`), { code, syscall, path: p });

/** Makes reads of the named files (by relative path) fail with their code while `on()` says so; every other read goes through. */
function failReads(faults: Map<string, string>, on: () => boolean) {
  const real = fs.readFileSync.bind(fs);
  return vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (on()) for (const [rel, code] of faults) if (slashes(p).endsWith(rel)) throw fault(code, String(p));
    return (real as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.readFileSync);
}

/** Makes stats of a path ending in `suffix` fail with `code`. */
function failStats(suffix: string, code: string) {
  const real = fs.statSync.bind(fs);
  return vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
    if (slashes(p).endsWith(suffix)) throw fault(code, String(p), 'stat');
    return (real as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.statSync);
}

/** Reads until the bound is crossed on the stand-in clock: IDENTITY_BLOCKED_AFTER.reads reads, that many bounds apart. */
async function pastTheBound(s: IdentityService, clock: { t: number }) {
  for (let i = 0; i < IDENTITY_BLOCKED_AFTER.reads; i++) { await s.status().catch(() => undefined); clock.t += IDENTITY_BLOCKED_AFTER.ms; }
}

const clocked = (dir: string, clock: { t: number }, logs: string[] = [], random?: (n: number) => Uint8Array) =>
  new IdentityService({ dataDir: dir, protector: new StandInProtector('user-a'), backupCost: CHEAP, log: (l) => logs.push(l), now: () => clock.t, ...(random ? { random } : {}) });

describe('third pass 1: a key file that cannot be read is BUSY only within the bound; then it says which file, and a lasting refusal opens the recovery routes', () => {
  it('the device key refused EPERM and the person key EACCES (as after a reset): BUSY at first, then unreadable naming both files and codes for good; restore opens with its confirm', async () => {
    const dir = dataDir();
    const a = service(dir).s;
    const made = await a.create({ displayName: 'Tester' });
    const backup = await a.backup(PASS);
    const deviceRel = keyFile('device', keyNumber(dir, 'device')), personRel = keyFile('person', keyNumber(dir, 'person'));
    failReads(new Map([[deviceRel, 'EPERM'], [personRel, 'EACCES']]), () => true);
    const clock = { t: 0 }, s = clocked(dir, clock);
    // within the bound: BUSY, naming a key file relative to the data folder, and every replacement refused
    const first = await refused(s.status(), 'BUSY');
    expect(first.message).toMatch(/collab\/identity\/(device|person)-key\.\d+\.json in Lattice Aspect's data folder/);
    expect(first.message).not.toContain(dir);
    await refused(s.fresh({ displayName: 'New', confirm: shown(made) }), 'BUSY');
    // eight looks over eight minutes (before the fix, all eight were BUSY, and so was every recovery route)
    const states: string[] = [];
    for (let i = 0; i < 8; i++) { clock.t += 60_000; states.push(await s.status().then((v) => v.state, (e: { code?: string }) => e.code!)); }
    expect(states).toEqual(Array(8).fill('unreadable'));
    const status = await s.status();
    expect(status).toMatchObject({ state: 'unreadable', keys: { person: 'unreadable', device: 'unreadable' }, recovery: ['restore', 'fresh', 'prepare-device'], confirmNeeded: true });
    expect(status.problems).toEqual(expect.arrayContaining([
      { file: 'person-key', path: personRel, failure: 'denied', code: 'EACCES' },
      { file: 'device-key', path: deviceRel, failure: 'denied', code: 'EPERM' },
    ]));
    expect(status.note).toContain('EPERM');
    expect(status.note).toContain('EACCES');
    expect(JSON.stringify(status)).not.toContain(slashes(dir));
    expect(JSON.stringify(status)).not.toContain(dir.replace(/\\/g, '\\\\'));
    // the way forward, with its confirm
    await refused(s.restore({ file: backup.bytes, passphrase: PASS }), 'CONFIRM_REQUIRED');
    const restored = await s.restore({ file: backup.bytes, passphrase: PASS, confirm: shown(status) });
    expect(restored.status).toMatchObject({ state: 'ready', personId: made.personId });
  });

  it('a key file held open: BUSY within the bound, then held, naming the file, with only retry; nothing is replaced; released, ready with the same keys', async () => {
    const dir = dataDir();
    const made = await service(dir).s.create({ displayName: 'Tester' });
    const deviceRel = keyFile('device', keyNumber(dir, 'device'));
    const before = snapshot(dir);
    let on = true;
    failReads(new Map([[deviceRel, 'EBUSY']]), () => on);
    const clock = { t: 0 }, s = clocked(dir, clock);
    await refused(s.status(), 'BUSY');
    await pastTheBound(s, clock);
    const status = await s.status();
    expect(status).toMatchObject({ state: 'held', keys: { person: 'readable', device: 'held' }, recovery: ['retry'], problems: [{ file: 'device-key', path: deviceRel, failure: 'held', code: 'EBUSY' }] });
    expect(status.note).toContain(deviceRel);
    await refused(s.recoverDevice({ confirm: shown(made) }), 'BUSY');
    await refused(s.fresh({ displayName: 'Lost', confirm: shown(made) }), 'BUSY');
    await refused(s.prepareDevice({ confirm: shown(made) }), 'BUSY');
    on = false;
    expect(snapshot(dir)).toEqual(before);
    expect(await s.status()).toMatchObject({ state: 'ready', deviceId: made.deviceId });
  });
});

describe('third pass 2: a confirmed replacement checks, at the moment of the change, that what is on disk is still what was confirmed', () => {
  it('blocked and confirmed, then the real identity reads again before the write: CONFIRM_STALE, nothing replaced or moved; the same for a restore', async () => {
    for (const how of ['fresh', 'restore'] as const) {
      const dir = dataDir();
      const a = service(dir).s;
      const made = await a.create({ displayName: 'Tester' });
      const backup = await a.backup(PASS);
      const before = snapshot(dir);
      let blocking = true, armed = false;
      failReads(new Map([[IDENTITY_FILE, 'EPERM']]), () => blocking);
      const clock = { t: 0 };
      // the fault clears while the new identity is being made, after its confirm was checked (the reviewer's window)
      const s = clocked(dir, clock, [], (n) => { if (armed) blocking = false; return cryptoRandom(n); });
      await pastTheBound(s, clock);
      const status = await s.status();
      expect([how, status.state, status.blocked?.reason]).toEqual([how, 'blocked', 'refused']);
      armed = true;
      const change = how === 'fresh' ? s.fresh({ displayName: 'Intruder', confirm: shown(status) }) : s.restore({ file: backup.bytes, passphrase: PASS, confirm: shown(status) });
      await refused(change, 'CONFIRM_STALE');
      expect([how, snapshot(dir)]).toEqual([how, before]);
      expect(await s.status()).toMatchObject({ state: 'ready', personId: made.personId, retired: [] });
      vi.restoreAllMocks();
    }
  });

  it('a blocking folder swapped for another between the confirm and the change, or another identity written in its place: CONFIRM_STALE, nothing moved', async () => {
    const dir = dataDir(), entry = path.join(dir, IDENTITY_FILE);
    fs.mkdirSync(entry, { recursive: true });
    let swap = false;
    const clock = { t: 0 };
    const s = clocked(dir, clock, [], (n) => { if (swap) { swap = false; fs.rmSync(entry, { recursive: true }); fs.mkdirSync(entry); fs.writeFileSync(path.join(entry, 'other.txt'), 'another folder'); } return cryptoRandom(n); });
    await pastTheBound(s, clock);
    const status = await s.status();
    expect(status.state).toBe('blocked');
    swap = true;
    await refused(s.fresh({ displayName: 'New', confirm: shown(status) }), 'CONFIRM_STALE');
    expect(fs.readFileSync(path.join(entry, 'other.txt'), 'utf8')).toBe('another folder');
    expect(fs.readdirSync(path.dirname(entry)).filter((n) => n.includes('.blocked-'))).toEqual([]);

    // a readable identity confirmed, and another identity's file put in its place before the change
    const other = dataDir();
    await service(other).s.create({ displayName: 'Someone else' });
    const otherText = fs.readFileSync(path.join(other, IDENTITY_FILE), 'utf8');
    const mine = dataDir();
    const made = await service(mine).s.create({ displayName: 'Tester' });
    let replace = false;
    const m = clocked(mine, { t: 0 }, [], (n) => { if (replace) { replace = false; fs.writeFileSync(path.join(mine, IDENTITY_FILE), otherText); } return cryptoRandom(n); });
    expect((await m.status()).state).toBe('ready');
    replace = true;
    await refused(m.fresh({ displayName: 'New', confirm: shown(made) }), 'CONFIRM_STALE');
    expect(fs.readFileSync(path.join(mine, IDENTITY_FILE), 'utf8')).toBe(otherText);
  });
});

describe('third pass 3: a folder on the way to the identity file is never moved; the state says so and offers only retry', () => {
  it('the collab folder cannot be looked at: blocked folder, retry only, every replacement refused BLOCKED, other packages\' files untouched', async () => {
    const dir = dataDir();
    const made = await service(dir).s.create({ displayName: 'Tester' });
    fs.writeFileSync(path.join(dir, 'collab', 'side-table.json'), '{"another":"package"}');
    const backup = await service(dir).s.backup(PASS);
    const before = snapshot(dir);
    failReads(new Map([[IDENTITY_FILE, 'EACCES']]), () => true);
    failStats('/collab', 'EACCES');
    const clock = { t: 0 }, s = clocked(dir, clock);
    await pastTheBound(s, clock);
    const status = await s.status();
    expect(status).toMatchObject({ state: 'blocked', blocked: { reason: 'folder', path: 'collab', code: 'EACCES' }, recovery: ['retry'], confirmNeeded: false });
    const confirm = { ...shown(status), blocked: status.blocked!.entry };
    await refused(s.fresh({ displayName: 'New', confirm }), 'BLOCKED');
    await refused(s.prepareDevice({ confirm }), 'BLOCKED');
    await refused(s.restore({ file: backup.bytes, passphrase: PASS, confirm }), 'BLOCKED');
    await refused(s.create({ displayName: 'New' }), 'BLOCKED');
    vi.restoreAllMocks();
    expect(snapshot(dir)).toEqual(before);
    expect(await s.status()).toMatchObject({ state: 'ready', personId: made.personId });
  });

  it('collab is a file: a blocked folder at once, nothing moved', async () => {
    const dir = dataDir();
    fs.writeFileSync(path.join(dir, 'collab'), 'a file where the folder should be');
    const clock = { t: 0 }, s = clocked(dir, clock);
    await pastTheBound(s, clock);
    const status = await s.status();
    expect(status).toMatchObject({ state: 'blocked', blocked: { reason: 'folder', path: 'collab' }, recovery: ['retry'] });
    await refused(s.fresh({ displayName: 'New', confirm: shown(status) }), 'BLOCKED');
    expect(fs.readdirSync(dir)).toEqual(['collab']);
    expect(fs.readFileSync(path.join(dir, 'collab'), 'utf8')).toBe('a file where the folder should be');
  });
});

describe('third pass 4: a stored name today\'s rules refuse is kept as it is until the person changes it, shown cleaned and marked', () => {
  it('unrelated writes (a backup, an avatar) leave the stored names untouched; a new name replaces only that one', async () => {
    const dir = dataDir();
    await service(dir).s.create({ displayName: 'Tester', deviceLabel: 'Desk' });
    const file = path.join(dir, IDENTITY_FILE);
    const tags = (text: string) => [...text].map((c) => cp(0xe0000 + c.charCodeAt(0))).join('');
    const storedName = `Tester${tags('hidden')}`, storedLabel = `Desk${cp(0x200b)}`;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.profile.displayName = storedName;
    raw.deviceLabel = storedLabel;
    raw.issued[0].label = storedLabel;
    fs.writeFileSync(file, JSON.stringify(raw));
    const s = service(dir).s;
    await s.backup(PASS);
    await s.profile({ avatar: 'a0123456789abcdef' });
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect([kept.profile.displayName, kept.deviceLabel, kept.issued[0].label, kept.profile.avatar]).toEqual([storedName, storedLabel, storedLabel, 'a0123456789abcdef']);
    expect(await s.status()).toMatchObject({ profile: { displayName: 'Tester', needsNewName: true }, deviceLabel: 'Desk', deviceLabelHint: { needsNewName: true } });
    await s.profile({ displayName: 'Tess' });
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect([after.profile.displayName, after.deviceLabel]).toEqual(['Tess', storedLabel]);
    expect((await s.status()).profile).toEqual({ displayName: 'Tess', avatar: 'a0123456789abcdef' });
  });
});

describe('third pass 5: no absolute path in any state, refusal or log line', () => {
  it('blocked names its entry relative to the data folder; a failed move aside and a failed write say the relative path; the log too', async () => {
    const dir = dataDir(), logs: string[] = [];
    fs.mkdirSync(path.join(dir, IDENTITY_FILE), { recursive: true });
    const clock = { t: 0 }, s = clocked(dir, clock, logs);
    await pastTheBound(s, clock);
    const status = await s.status();
    expect(status.blocked).toMatchObject({ reason: 'not-a-file', path: IDENTITY_FILE });
    const absolute = [dir, slashes(dir), dir.replace(/\\/g, '\\\\')];
    for (const a of absolute) expect(JSON.stringify(status)).not.toContain(a);
    const realRename = fs.renameSync.bind(fs);
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (slashes(from).endsWith(IDENTITY_FILE)) throw fault('ENOTEMPTY', String(from), 'rename');
      return realRename(from, to);
    }) as typeof fs.renameSync);
    const blocked = await refused(s.fresh({ displayName: 'New', confirm: shown(status) }), 'BLOCKED');
    expect(blocked.message).toContain(IDENTITY_FILE);
    for (const a of absolute) expect(blocked.message).not.toContain(a);
    spy.mockRestore();
    const made = await s.fresh({ displayName: 'New', confirm: shown(status) });
    expect(logs.some((l) => l.includes(`${IDENTITY_FILE}.blocked-`))).toBe(true);
    for (const a of absolute) expect(logs.join('\n')).not.toContain(a);
    // a write the file system refuses: the error that leaves the service names the file relatively
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (slashes(to).endsWith(IDENTITY_FILE)) throw fault('EACCES', String(to), 'rename');
      return realRename(from, to);
    }) as typeof fs.renameSync);
    const error = await s.profile({ displayName: 'Again' }).then(() => null, (e: Error) => e);
    expect(error?.message).toContain(IDENTITY_FILE);
    for (const a of absolute) expect(error?.message).not.toContain(a);
    expect(made.state).toBe('ready');
  });
});

describe('third pass 6: lookalike, styled and blank names', () => {
  const ok = (displayName: string) => identityCreateSchema.safeParse({ displayName }).success;
  it('refused: styled letters (mathematical bold, full-width, circled), the braille blank, U+FFFC, and variation selectors that follow no emoji base', () => {
    const bold = cp(0x1d413, 0x1d428, 0x1d427, 0x1d432), wide = cp(0xff34, 0xff4f, 0xff4e, 0xff59), circled = cp(0x24e3, 0x24de, 0x24dd, 0x24e8);
    const bad = [bold, wide, circled, `Robin${cp(0x2800)}`, cp(0x2800), `Bob${cp(0xfffc)}`, `1${cp(0xfe0f)}`, `Pat 2${cp(0xfe0e)}`, `#${cp(0xfe0f)}`, `Robin${cp(0xb2)}`, `${cp(0xfb01)}ona`];
    for (const name of bad) expect([JSON.stringify(name), ok(name)]).toEqual([JSON.stringify(name), false]);
  });

  it('kept: a keycap, an emoji with its selector, the ordinal of "Mª José", a Thai name with sara am, half-width katakana, and a name that mixes alphabets', () => {
    const good = [cp(0x31, 0xfe0f, 0x20e3), cp(0x2764, 0xfe0f), 'Mª José', cp(0xe01, 0xe33, 0xe1e, 0xe25), cp(0xff76, 0xff80, 0xff76, 0xff85), `T${cp(0x43e)}ny`];
    for (const name of good) expect([JSON.stringify(name), ok(name)]).toEqual([JSON.stringify(name), true]);
  });

  it('a name that mixes alphabets within one word is kept and carries mixedScript; an ordinary one does not', async () => {
    const s = service(dataDir()).s;
    const made = await s.create({ displayName: `T${cp(0x43e)}ny`, deviceLabel: 'Desk' });
    expect(made.profile).toMatchObject({ displayName: `T${cp(0x43e)}ny`, mixedScript: true });
    expect(made.deviceLabelHint).toBeUndefined();
    expect((await s.profile({ displayName: 'Robin' })).profile).toEqual({ displayName: 'Robin', avatar: null });
  });
});

/** A person-signed floor as a host would carry it: this person's key restored from a backup in another data folder at `at`. */
async function floorFrom(s: IdentityService, at: number) {
  const backup = await s.backup(PASS);
  const elsewhere = dataDir();
  await service(elsewhere, 'user-b', [], new StandInProtector('user-b'), () => at).s.restore({ file: backup.bytes, passphrase: PASS });
  const read = readIdentityRecord(elsewhere);
  if (read.kind !== 'ok') throw new Error('no identity');
  return read.record.revocations.at(-1)!;
}

describe('third pass 7: the binding helper cuts labels between code points and says to raise a floor notice only when needed, once per floor', () => {
  it('the label handed to the engine never splits an emoji', async () => {
    const s = service(dataDir()).s;
    await s.create({ displayName: `${'a'.repeat(119)}${cp(0x1f600)}` });
    let sent: { label?: string } = {};
    const engine = { request: async (_op: string, body: unknown) => { sent = body as { label?: string }; return { ok: true, value: {} }; } };
    await provideIdentity(s, engine as never);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(sent.label ?? '')).toBe(false);
    expect(sent.label).toBe('a'.repeat(119));
  });

  it('a notice for a floor that needs a raise, once per floor value; none for a repeat, another project with the same floor, or a floor already met', async () => {
    const T = 1_800_000_000_000;
    const s = service(dataDir(), 'user-a', [], new StandInProtector('user-a'), () => T).s;
    await s.create({ displayName: 'Tester' });
    const floor = await floorFrom(s, T);
    const first = await reportFloorTooLow(s, { projectId: 'p1', statement: floor.statement });
    expect(first).toMatchObject({ satisfied: false, notice: true });
    expect(await reportFloorTooLow(s, { projectId: 'p1', statement: floor.statement })).toMatchObject({ notice: false });
    expect(await reportFloorTooLow(s, { projectId: 'p2', statement: floor.statement })).toMatchObject({ notice: false });
    await s.raiseFloor({ statement: floor.statement, confirm: first.confirm! });
    expect(await reportFloorTooLow(s, { projectId: 'p1', statement: floor.statement })).toMatchObject({ satisfied: true, notice: false });
    const higher = await floorFrom(s, 1_000);
    expect(await reportFloorTooLow(s, { projectId: 'p1', statement: higher.statement })).toMatchObject({ satisfied: false, notice: true });
    expect(await reportFloorTooLow(s, { projectId: 'p1', statement: higher.statement })).toMatchObject({ notice: false });
  });
});

describe('third pass 8: a change another Lattice Aspect on the same data folder wrote is seen and never written over', () => {
  it('a change in flight when the file moves is refused CHANGED_ELSEWHERE, the other change survives, and looked at again it goes through on top', async () => {
    const dir = dataDir();
    const a = service(dir).s;
    await a.create({ displayName: 'Tester' });
    const slow = new StandInProtector('user-a'), unprotect = slow.unprotect.bind(slow);
    let during: (() => Promise<unknown>) | null = () => a.profile({ displayName: 'Renamed by A' });
    slow.unprotect = async (cipher: string) => { const f = during; during = null; if (f) await f(); return unprotect(cipher); };
    const b = service(dir, 'user-a', [], slow).s;
    await refused(b.profile({ deviceLabel: 'Desk of B' }), 'CHANGED_ELSEWHERE');
    const read = readIdentityRecord(dir);
    expect(read.kind === 'ok' && [read.record.profile.displayName, read.record.deviceLabel]).toEqual(['Renamed by A', null]);
    expect((await b.status()).profile?.displayName).toBe('Renamed by A');
    await b.profile({ deviceLabel: 'Desk of B' });
    const after = readIdentityRecord(dir);
    expect(after.kind === 'ok' && [after.record.profile.displayName, after.record.deviceLabel]).toEqual(['Renamed by A', 'Desk of B']);
  });

  it('the state shows what another instance wrote, without a write of its own', async () => {
    const dir = dataDir();
    const a = service(dir).s, b = service(dir).s;
    await a.create({ displayName: 'Tester' });
    expect((await b.status()).profile?.displayName).toBe('Tester');
    await a.profile({ displayName: 'Renamed by A' });
    expect((await b.status()).profile?.displayName).toBe('Renamed by A');
  });
});
