import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiskBridge } from '../bridge.js';
import { stableRead } from '../stable-read.js';
import { LF, docId, faultyFs, lines, rig, sha, stateOf, until, type Faults, type Rig } from './fixtures.js';

/**
 * The 4B second fix pass (2026-11-22): the re-review's sequences, one or more tests per item, each run against the code
 * at 38b7b145 and seen to fail there before the fix. The item numbers are the brief's. No test waits a fixed time for a
 * result: each waits for a condition, for `settled()`, or for the bridge's own work to end.
 */

let r: Rig;
afterEach(async () => { await r?.stopAll(); });

const BASE = lines('one', 'two', 'three');
const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms))]);
const temps = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));
const injected = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
const preservedCount = (rg: Rig): number => { const d = path.join(rg.state, 'preserved'); return fs.existsSync(d) ? fs.readdirSync(d).length : 0; };

// Whether this volume treats names differing only in case as one (NTFS does, by default).
const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-probe-'));
fs.writeFileSync(path.join(probeDir, 'case-probe'), 'x');
const CASE_INSENSITIVE = fs.existsSync(path.join(probeDir, 'CASE-PROBE'));
if (!CASE_INSENSITIVE) console.warn('case-only rename test skipped: this volume tells names apart by case');

interface Inner { mapping: Map<string, string>; store: { records: Map<string, { docId: string; mapped: boolean }> }; running: Map<unknown, unknown> }
const inner = (b: DiskBridge): Inner => b as unknown as Inner;

/** One document maps to exactly one path. Checked on every change the bridge emits, and again at the end of each test. */
function watchMapping(b: DiskBridge): string[] {
  const violations: string[] = [];
  const check = () => {
    const docs = [...inner(b).mapping.values()];
    if (new Set(docs).size !== docs.length) violations.push(JSON.stringify([...inner(b).mapping]));
  };
  b.onChange(check);
  return violations;
}
function mappingSettled(b: DiskBridge): void {
  const { mapping, store } = inner(b);
  const docs = [...mapping.values()];
  expect(new Set(docs).size).toBe(docs.length);
  for (const [p, rec] of store.records) if (rec.mapped) expect(mapping.get(p)).toBe(rec.docId);
}

function writeRecord(rg: Rig, records: unknown[], ops: unknown[] = []): void {
  fs.mkdirSync(rg.state, { recursive: true });
  fs.writeFileSync(path.join(rg.state, 'bridge.json'), JSON.stringify({ version: 1, root: fs.realpathSync.native(rg.root), rootIdentity: null, records, ops }));
}

describe('1. content leaves the disk only for a file the bridge last projected, or by the person\'s choice', () => {
  it('a file the person created where only an intent was recorded is attached and kept, and nothing is sent', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    // The app recorded the intent to write a fresh a.md, then stopped before writing it; the person made their own.
    writeRecord(r, [{ path: 'a.md', docId: id, diskHash: null, textHash: null, revision: null, epoch: null, format: null, origin: null, held: null, mapped: true, updatedAt: 0,
      pending: { diskHash: sha(BASE), textHash: sha(BASE), revision: 1, epoch: 1, format: LF, at: 0 } }]);
    r.write('a.md', 'my private local text\n');
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    await b.settled();
    expect(r.docs.proposals).toEqual([]);
    expect(r.docs.submitted).toEqual([]);
    expect(r.docs.artifacts).toEqual([]);
    expect(stateOf(b, 'a.md')).toMatchObject({ state: 'dirty-local', choices: ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'] });
    expect(r.read('a.md')).toBe('my private local text\n');
  }, 30_000);

  it('a save with its baseline lost is kept, not sent whole; it leaves only when the person proposes it', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    // The record says the bridge projected BASE here (with the witness the third fix pass added), but the baseline text
    // is gone from the side store.
    writeRecord(r, [{ path: 'a.md', docId: id, diskHash: sha(BASE), textHash: sha(BASE), revision: 1, epoch: 1, format: LF, origin: 'project', held: null, mapped: true, updatedAt: 0, pending: null,
      projected: { path: 'a.md', docId: id, diskHash: sha(BASE) } }]);
    r.write('a.md', BASE.replace('two', 'my edit'));
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    await b.settled();
    expect(r.docs.proposals).toEqual([]);
    expect(r.docs.submitted).toEqual([]);
    expect(stateOf(b, 'a.md')).toMatchObject({ state: 'missing-baseline', choices: ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'] });
    await b.resolveLocal('a.md', 'keep-mine-as-proposal');
    expect(r.docs.proposals).toHaveLength(1);
  }, 30_000);
});

describe('2. a write never removes a file outside the root that it did not create', () => {
  it('a folder swapped for a junction while the file is written: the person\'s file already outside is left exactly as it was', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    fs.mkdirSync(r.file('sub'));
    const outside = path.join(r.dir, 'outside');
    fs.mkdirSync(outside);
    const theirs = path.join(outside, 'a.md');
    fs.writeFileSync(theirs, BASE);
    const before = fs.statSync(theirs, { bigint: true });
    const faults: Faults = {};
    faults.before = (op, file) => {
      if (op === 'writeDurable' && path.basename(path.dirname(file)) === 'sub' && !fs.lstatSync(r.file('sub')).isSymbolicLink()) {
        fs.rmSync(r.file('sub'), { recursive: true });
        fs.symlinkSync(outside, r.file('sub'), 'junction');
      }
    };
    const b = r.make({ mapping: { 'sub/a.md': id }, fs: faultyFs(faults) });
    await b.start();
    await b.settled();
    expect(fs.readdirSync(outside)).toEqual(['a.md']);
    expect(fs.readFileSync(theirs, 'utf8')).toBe(BASE);
    expect(fs.statSync(theirs, { bigint: true }).ino).toBe(before.ino);
    expect(stateOf(b, 'sub/a.md')).toMatchObject({ state: 'refused', refusal: 'escapes-root' });
  }, 30_000);

  it('an escape found after the rename removes only the bridge\'s own file, never one that was there already with the same content', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    fs.mkdirSync(r.file('sub'));
    const outside = path.join(r.dir, 'outside');
    fs.mkdirSync(outside);
    const theirs = path.join(outside, 'a.md');
    fs.writeFileSync(theirs, BASE);
    const before = fs.statSync(theirs, { bigint: true });
    const faults: Faults = {};
    let armed = false, swapped = false;
    const target = path.join('sub', 'a.md');
    // Once the file is installed (the rename onto sub/a.md, or the write of it), the next look at its real path finds the
    // folder swapped for a junction to a place where the person already has the same file.
    faults.before = (op, file, args) => {
      if (!armed && ((op === 'rename' && String(args[1]).endsWith(target)) || (op === 'writeDurable' && file.endsWith(target)))) armed = true;
      else if (armed && !swapped && op === 'realpath' && file.endsWith(target)) {
        swapped = true;
        fs.renameSync(r.file('sub'), r.file('sub-old'));
        fs.symlinkSync(outside, r.file('sub'), 'junction');
      }
    };
    const b = r.make({ mapping: { 'sub/a.md': id }, fs: faultyFs(faults) });
    await b.start();
    await b.settled();
    expect(swapped).toBe(true);
    expect(fs.readFileSync(theirs, 'utf8')).toBe(BASE);
    expect(fs.statSync(theirs, { bigint: true }).ino).toBe(before.ino);
    expect(stateOf(b, 'sub/a.md')).toMatchObject({ state: 'refused', refusal: 'escapes-root' });
  }, 30_000);
});

describe('3. renames from the project are a permutation', () => {
  it('a three-way cycle moves every file, through a temporary name, and each document has one path throughout', async () => {
    r = rig();
    const [a, b2, c] = [1, 2, 3].map(docId) as [string, string, string];
    r.docs.add(a, lines('text of a'));
    r.docs.add(b2, lines('text of b'));
    r.docs.add(c, lines('text of c'));
    const b = r.make({ mapping: { 'a.md': a, 'b.md': b2, 'c.md': c } });
    const violations = watchMapping(b);
    await b.start();
    await b.settled();
    r.docs.notify({ kind: 'rename', docId: a, from: 'a.md', to: 'b.md' });
    r.docs.notify({ kind: 'rename', docId: b2, from: 'b.md', to: 'c.md' });
    r.docs.notify({ kind: 'rename', docId: c, from: 'c.md', to: 'a.md' });
    await within(b.settled(), 8_000, 'the cycle');
    expect(r.read('b.md')).toBe(lines('text of a'));
    expect(r.read('c.md')).toBe(lines('text of b'));
    expect(r.read('a.md')).toBe(lines('text of c'));
    expect(stateOf(b, 'a.md')).toMatchObject({ docId: c, state: 'in-sync' });
    expect(stateOf(b, 'b.md')).toMatchObject({ docId: a, state: 'in-sync' });
    expect(stateOf(b, 'c.md')).toMatchObject({ docId: b2, state: 'in-sync' });
    expect(temps(r.root)).toEqual([]);
    r.docs.set(c, lines('c moved and edited'));
    await until(() => expect(r.read('a.md')).toBe(lines('c moved and edited')));
    expect(violations).toEqual([]);
    mappingSettled(b);
  }, 30_000);

  it('a rename waiting for a document that is then deleted runs once its path is free', async () => {
    r = rig();
    const [a, b2] = [docId(1), docId(2)];
    r.docs.add(a, lines('text of a'));
    r.docs.add(b2, lines('text of b'));
    const b = r.make({ mapping: { 'a.md': a, 'b.md': b2 } });
    const violations = watchMapping(b);
    await b.start();
    await b.settled();
    r.docs.notify({ kind: 'rename', docId: a, from: 'a.md', to: 'b.md' });
    r.docs.notify({ kind: 'delete', docId: b2, path: 'b.md' });
    await within(b.settled(), 8_000, 'the delete and the rename');
    expect(fs.existsSync(r.file('a.md'))).toBe(false);
    expect(r.read('b.md')).toBe(lines('text of a'));
    expect(stateOf(b, 'b.md')).toMatchObject({ docId: a, state: 'in-sync' });
    expect([...inner(b).mapping]).toEqual([['b.md', a]]);
    expect(violations).toEqual([]);
    mappingSettled(b);
  }, 30_000);

  it('a document renamed again while its first rename waits ends at the new path, and the other document keeps its own', async () => {
    r = rig();
    const [a, b2] = [docId(1), docId(2)];
    r.docs.add(a, lines('text of a'));
    r.docs.add(b2, lines('text of b'));
    const b = r.make({ mapping: { 'a.md': a, 'b.md': b2 } });
    const violations = watchMapping(b);
    await b.start();
    await b.settled();
    r.docs.notify({ kind: 'rename', docId: a, from: 'a.md', to: 'b.md' });
    // The project then moves it on from where it believes it is.
    r.docs.notify({ kind: 'rename', docId: a, from: 'b.md', to: 'c.md' });
    await within(b.settled(), 8_000, 'the renames');
    expect(fs.existsSync(r.file('a.md'))).toBe(false);
    expect(r.read('c.md')).toBe(lines('text of a'));
    expect(r.read('b.md')).toBe(lines('text of b'));
    expect(Object.fromEntries(inner(b).mapping)).toEqual({ 'b.md': b2, 'c.md': a });
    expect(violations).toEqual([]);
    mappingSettled(b);
  }, 30_000);

  it('when the old name will not go after the hard link, the link is taken back: the file is never left under two names', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults) });
    const violations = watchMapping(b);
    await b.start();
    await b.settled();
    faults.before = (op, file) => { if (op === 'remove' && path.basename(file) === 'a.md') throw injected('EPERM'); };
    r.docs.notify({ kind: 'rename', docId: id, from: 'a.md', to: 'b.md' });
    await within(b.settled(), 8_000, 'the rename');
    expect(r.read('a.md')).toBe(BASE);
    expect(r.read('b.md')).toBe(BASE);
    expect(fs.statSync(r.file('a.md'), { bigint: true }).ino).not.toBe(fs.statSync(r.file('b.md'), { bigint: true }).ino);
    expect(stateOf(b, 'a.md')).toMatchObject({ state: 'renamed-in-project-kept', detail: expect.stringContaining('EPERM') });
    expect(stateOf(b, 'b.md')).toMatchObject({ docId: id, state: 'in-sync' });
    expect(violations).toEqual([]);
    mappingSettled(b);
  }, 30_000);

  it.skipIf(!CASE_INSENSITIVE)('a rename that only changes the letter case is carried out', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const b = r.make({ mapping: { 'a.md': id } });
    const violations = watchMapping(b);
    await b.start();
    await b.settled();
    r.docs.notify({ kind: 'rename', docId: id, from: 'a.md', to: 'A.md' });
    await within(b.settled(), 8_000, 'the rename');
    expect(fs.readdirSync(r.root)).toEqual(['A.md']);
    expect(stateOf(b, 'A.md')).toMatchObject({ docId: id, state: 'in-sync' });
    expect(stateOf(b, 'a.md')).toBeUndefined();
    r.docs.set(id, lines('renamed and edited'));
    await until(() => expect(r.read('A.md')).toBe(lines('renamed and edited')));
    expect(violations).toEqual([]);
    mappingSettled(b);
  }, 30_000);
});

describe('4. after stop returns nothing writes', () => {
  it('work given up on at the deadline makes no write when it later goes on', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults), stopDeadlineMs: 300 });
    await b.start();
    await b.settled();
    let release!: () => void;
    const stuck = new Promise<void>((res) => { release = res; });
    let reached = false;
    faults.before = async (op, file) => { if (op === 'readFile' && file.endsWith('a.md')) { reached = true; await stuck; } };
    r.docs.set(id, lines('changed in the project'));
    await until(() => expect(reached).toBe(true));
    const report = await within(b.stop(), 5_000, 'stop');
    expect(report.abandoned).toEqual(['a.md']);
    const record = fs.readFileSync(path.join(r.state, 'bridge.json'));
    const writes: string[] = [];
    faults.before = (op, file) => { if (['writeDurable', 'rename', 'link', 'createExclusive', 'remove', 'mkdir', 'mkdirOne'].includes(op)) writes.push(`${op} ${path.basename(file)}`); };
    release();
    // The given-up job runs on to its end: wait for that, not for a time.
    await until(() => expect(inner(b).running.size).toBe(0));
    expect(writes).toEqual([]);
    expect(r.read('a.md')).toBe(BASE);
    expect(fs.readFileSync(path.join(r.state, 'bridge.json'))).toEqual(record);
  }, 30_000);
});

describe('5. leftovers are put right at the next start', () => {
  it('a crash with a deleted file moved aside: the delete completes from its intent, and nothing is left hidden', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const first = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults), stopDeadlineMs: 300 });
    await first.start();
    await first.settled();
    let release!: () => void;
    const stuck = new Promise<void>((res) => { release = res; });
    let reached = false;
    // The process dies while the file is aside, before it is hashed there.
    faults.before = async (op, file) => { if (op === 'hashFile' && /aos-bridge-del-/.test(file)) { reached = true; await stuck; } };
    r.docs.notify({ kind: 'delete', docId: id, path: 'a.md' });
    await until(() => expect(reached).toBe(true));
    expect(fs.existsSync(r.file('a.md'))).toBe(false);
    expect(temps(r.root)).toHaveLength(1);
    await first.stop();
    // A real crash never resumes: the stuck call is let go only after the next start has put things right.
    r.docs.docs.delete(id);
    const second = r.make({ mapping: {} });
    await second.start();
    await second.settled();
    expect(fs.readdirSync(r.root)).toEqual([]);
    release();
  }, 30_000);

  it('a crash in the middle of an exchange: the moved file is put back from its intent, and nothing is sent', async () => {
    r = rig();
    const [a, b2] = [docId(1), docId(2)];
    r.docs.add(a, lines('text of a'));
    r.docs.add(b2, lines('text of b'));
    const faults: Faults = {};
    const first = r.make({ mapping: { 'a.md': a, 'b.md': b2 }, fs: faultyFs(faults), stopDeadlineMs: 300 });
    await first.start();
    await first.settled();
    let release!: () => void;
    const stuck = new Promise<void>((res) => { release = res; });
    let reached = false;
    // One file has gone to the temporary name; the process dies as the other is about to move onto the name it freed.
    let links = 0;
    faults.before = async (op) => { if (op === 'link' && ++links === 2) { reached = true; await stuck; } };
    r.docs.notify({ kind: 'rename', docId: a, from: 'a.md', to: 'b.md' });
    r.docs.notify({ kind: 'rename', docId: b2, from: 'b.md', to: 'a.md' });
    await until(() => expect(reached).toBe(true));
    expect(temps(r.root)).toHaveLength(1);
    expect(['a.md', 'b.md'].filter((n) => fs.existsSync(r.file(n)))).toHaveLength(1);
    await first.stop();
    release();
    const second = r.make({ mapping: { 'a.md': b2, 'b.md': a } });
    await second.start();
    await second.settled();
    expect(temps(r.root)).toEqual([]);
    expect(r.read('a.md')).toBe(lines('text of a'));
    expect(r.read('b.md')).toBe(lines('text of b'));
    expect(r.docs.submitted).toEqual([]);
    expect(r.docs.proposals).toEqual([]);
  }, 30_000);

  it('a leftover with no intent is put back under its name when free, and otherwise kept and listed, never deleted', async () => {
    r = rig();
    r.write('.notes.md.aos-bridge-del-0123abcd.tmp', 'my notes\n');
    r.write('.b.md.aos-bridge-swap-89abcdef.tmp', 'moved aside\n');
    r.write('b.md', 'already here\n');
    const b = r.make({ mapping: {} });
    const snap = await b.start();
    await b.settled();
    expect(r.read('notes.md')).toBe('my notes\n');
    expect(fs.existsSync(r.file('.notes.md.aos-bridge-del-0123abcd.tmp'))).toBe(false);
    expect(r.read('b.md')).toBe('already here\n');
    expect(r.read('.b.md.aos-bridge-swap-89abcdef.tmp')).toBe('moved aside\n');
    expect(snap.extraLocal).toEqual(expect.arrayContaining(['.b.md.aos-bridge-swap-89abcdef.tmp', 'notes.md', 'b.md']));
  }, 30_000);
});

describe('6. the side store does not leak', () => {
  it('copies are dropped when holds end through adopt, release, forget and an exchange, so room for one copy is enough', async () => {
    r = rig();
    const [a, v, c, d, e] = [1, 2, 3, 4, 5].map(docId) as [string, string, string, string, string];
    r.docs.add(a, BASE);
    r.docs.addVersioned(v, sha('the project\'s picture'));
    r.docs.add(c, BASE);
    r.docs.add(d, BASE);
    r.docs.add(e, lines('text of e'));
    r.write('a.md', 'mine a\n');
    const b = r.make({ mapping: { 'a.md': a, 'v.png': v, 'c.md': c, 'd.md': d, 'e.md': e }, sideStore: { maxBytes: 1 << 20, maxCount: 1 } });
    await b.start();
    await b.settled();
    // adopt: the project takes the local text.
    expect(stateOf(b, 'a.md')?.state).toBe('dirty-local');
    expect(preservedCount(r)).toBe(1);
    r.docs.set(a, 'mine a\n');
    await until(() => expect(stateOf(b, 'a.md')?.state).toBe('in-sync'));
    await b.settled();
    expect(preservedCount(r)).toBe(0);
    // release: a versioned-only file that becomes the project's version.
    const picture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]);
    r.write('v.png', picture);
    await until(() => expect(stateOf(b, 'v.png')?.state).toBe('dirty-local'));
    await b.settled();
    expect(preservedCount(r)).toBe(1);
    r.docs.docs.set(v, { ...r.docs.docs.get(v)!, contentHash: sha(picture) });
    await b.rescan();
    await b.settled();
    expect(stateOf(b, 'v.png')?.state).toBe('versioned-only');
    expect(preservedCount(r)).toBe(0);
    // forget: a held conflict whose file the person removes, then the project deletes the document.
    r.docs.set(c, BASE.replace('two', 'TWO'), { notify: false });
    r.write('c.md', BASE.replace('two', '2'));
    await until(() => expect(stateOf(b, 'c.md')?.state).toBe('conflict'));
    await b.settled();
    expect(preservedCount(r)).toBe(1);
    fs.rmSync(r.file('c.md'));
    await b.settled();
    r.docs.notify({ kind: 'delete', docId: c, path: 'c.md' });
    await until(() => expect(stateOf(b, 'c.md')).toBeUndefined());
    await b.settled();
    expect(preservedCount(r)).toBe(0);
    // An exchange in which one side was held: its copy goes, so the other side's file can be held in its place.
    r.docs.set(d, BASE.replace('two', 'TWO'), { notify: false });
    r.write('d.md', BASE.replace('two', '2'));
    await until(() => expect(stateOf(b, 'd.md')?.state).toBe('conflict'));
    await b.settled();
    fs.rmSync(r.file('d.md'));
    await b.settled();
    r.docs.notify({ kind: 'rename', docId: d, from: 'd.md', to: 'e.md' });
    r.docs.notify({ kind: 'rename', docId: e, from: 'e.md', to: 'd.md' });
    await within(b.settled(), 8_000, 'the exchange');
    expect(stateOf(b, 'e.md')).toMatchObject({ docId: d, state: 'rename-target-exists' });
    expect(r.read('e.md')).toBe(lines('text of e'));
    expect(preservedCount(r)).toBe(1);
  }, 30_000);

  // Changed by the third fix pass (item 4): a copy no record names is no longer deleted at start, since the record that
  // would have named it may be gone or another folder's. It is kept and listed until the person discards it, and it
  // counts against the bound until then (the file is left exactly as it is meanwhile).
  it('a copy left from an earlier run is kept and listed, and counts only until the person discards it', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    fs.mkdirSync(path.join(r.state, 'preserved'), { recursive: true });
    fs.writeFileSync(path.join(r.state, 'preserved', sha('left over')), 'left over');
    r.write('a.md', 'mine\n');
    const b = r.make({ mapping: { 'a.md': id }, sideStore: { maxBytes: 1 << 20, maxCount: 1 } });
    await b.start();
    await b.settled();
    expect(stateOf(b, 'a.md')?.state).toBe('side-store-full');
    expect(r.read('a.md')).toBe('mine\n');
    expect(b.snapshot().unclaimed).toEqual([{ hash: sha('left over'), size: 9, root: null, path: null, at: null }]);
    expect(await b.discardUnclaimed(sha('left over'))).toBe(true);
    expect(b.snapshot().unclaimed).toEqual([]);
    expect(preservedCount(r)).toBe(0);
  }, 30_000);

  it('confirming a replaced folder puts each kept version beside its file there before letting go of it', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    r.write('a.md', 'mine a\n');
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    await b.settled();
    expect(stateOf(b, 'a.md')?.state).toBe('dirty-local');
    fs.rmSync(r.root, { recursive: true });
    fs.mkdirSync(r.root);
    await b.rescan();
    expect(b.snapshot()).toMatchObject({ status: 'paused', pause: { reason: 'root-changed' } });
    await b.resume({ acceptRoot: true });
    await b.settled();
    const side = fs.readdirSync(r.root).find((n) => n.startsWith('a.mine-'));
    expect(side).toBeDefined();
    expect(fs.readFileSync(path.join(r.root, side!), 'utf8')).toBe('mine a\n');
    expect(r.read('a.md')).toBe(BASE);
    expect(preservedCount(r)).toBe(0);
  }, 30_000);
});

describe('7 and 8. reads', () => {
  it('a file that grows past the limit between the stat and the read is never read whole', async () => {
    r = rig();
    const f = r.file('grow.bin');
    fs.writeFileSync(f, Buffer.alloc(50, 0x61));
    let grown = false;
    const faults: Faults = { before: (op, file) => { if (!grown && op === 'readFile' && file === f) { grown = true; fs.appendFileSync(f, Buffer.alloc(10_000, 0x62)); } } };
    const fsp = faultyFs(faults);
    const result = await stableRead(fsp, f, { settleMs: 5, retries: 4, lockRetries: 2, lockBackoffMs: 1 }, (ms) => new Promise((res) => setTimeout(res, ms)), 100);
    expect(grown).toBe(true);
    expect(Math.max(...fsp.reads.map((x) => x.size))).toBeLessThanOrEqual(101);
    expect(result).toMatchObject({ kind: 'content', bytes: null, size: 10_050 });
  }, 30_000);

  it('a slow truncate-then-write editor is not submitted as an empty document', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    // The default wait for an emptied file (the test timing leaves it alone).
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    await b.settled();
    fs.writeFileSync(r.file('a.md'), '');
    // The editor writes the text a second after truncating: slower than the half second the first fix pass waited.
    const saved = BASE.replace('two', 'TWO');
    setTimeout(() => fs.writeFileSync(r.file('a.md'), saved), 1_000);
    await until(() => expect(r.docs.submitted.length).toBeGreaterThan(0));
    await b.settled();
    expect(r.docs.submitted.map((s) => s.text)).toEqual([saved]);
  }, 30_000);
});
