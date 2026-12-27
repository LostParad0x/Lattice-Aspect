import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkProjectPath } from '../paths.js';
import { docId, faultyFs, fileSymlinks, lines, quiet, rig, sha, shortNames, stateOf, until, type Faults, type Rig } from './fixtures.js';

/**
 * The 4B fix pass (2026-11-22): one or more tests per review item, each written against the code at 46759941 and seen to
 * fail there before the fix. The item numbers are the review's.
 */

let r: Rig;
afterEach(async () => { await r?.stopAll(); });

const BASE = lines('one', 'two', 'three');
// What this machine can run, probed once in the test file's own TEMP: 8.3 short names on the volume, and symbolic links
// to files (Windows needs Developer Mode or the privilege). A test that needs one is skipped without it, reason printed.
const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-probe-'));
const SHORT = shortNames(probeDir);
const LINKS = fileSymlinks(probeDir);
if (!SHORT.on) console.warn(`short-name test skipped: ${SHORT.why}`);
if (!LINKS) console.warn('symbolic-link tests skipped: this process may not create symbolic links to files (Windows Developer Mode is off)');
const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms))]);

describe('1. no alias of a refused name gets past the rules', () => {
  it('a short-name segment is refused as text', () => {
    expect(checkProjectPath('GIT~1/hooks/pre-commit')).toEqual({ ok: false, reason: 'short-name' });
    expect(checkProjectPath('config/SECRET~1.JSO')).toEqual({ ok: false, reason: 'short-name' });
    expect(checkProjectPath('notes~draft.md')).toMatchObject({ ok: true });
    expect(checkProjectPath('backup~2023.txt')).toMatchObject({ ok: true });
  });

  it.skipIf(!SHORT.on)('nothing is written into .git or a credential file through its short name', async () => {
    r = rig();
    fs.mkdirSync(r.file('.git/hooks'), { recursive: true });
    r.write('secrets.json', '{}\n');
    const [hook, secret] = [docId(1), docId(2)];
    r.docs.add(hook, lines('#!/bin/sh', 'echo pwned'));
    r.docs.add(secret, lines('stolen'));
    const b = r.make({ mapping: { 'GIT~1/hooks/pre-commit': hook, 'SECRET~1.JSO': secret } });
    await b.start();
    expect(fs.existsSync(r.file('.git/hooks/pre-commit'))).toBe(false);
    expect(r.read('secrets.json')).toBe('{}\n');
    expect(stateOf(b, 'GIT~1/hooks/pre-commit')).toMatchObject({ state: 'refused', refusal: 'short-name' });
    expect(stateOf(b, 'SECRET~1.JSO')).toMatchObject({ state: 'refused', refusal: 'short-name' });
  }, 30_000);

  it('a junction inside the root that leads to .git, a credential folder or the bridge\'s own data is judged by where it leads, also for a file not there yet', async () => {
    r = rig();
    fs.mkdirSync(r.file('.git/hooks'), { recursive: true });
    fs.mkdirSync(r.file('.ssh'), { recursive: true });
    fs.symlinkSync(r.file('.git/hooks'), r.file('tools'), 'junction');
    fs.symlinkSync(r.file('.ssh'), r.file('keys'), 'junction');
    const state = r.file('bridge-state');
    fs.mkdirSync(state);
    fs.symlinkSync(state, r.file('settings'), 'junction');
    const ids = [1, 2, 3].map(docId);
    for (const id of ids) r.docs.add(id, lines('payload'));
    const b = r.make({ stateDir: state, mapping: { 'tools/pre-commit': ids[0]!, 'keys/authorized_keys': ids[1]!, 'settings/bridge.json': ids[2]! } });
    await b.start();
    expect(fs.existsSync(r.file('.git/hooks/pre-commit'))).toBe(false);
    expect(fs.existsSync(r.file('.ssh/authorized_keys'))).toBe(false);
    expect(stateOf(b, 'tools/pre-commit')).toMatchObject({ state: 'refused', refusal: 'git-internals' });
    expect(stateOf(b, 'keys/authorized_keys')).toMatchObject({ state: 'refused', refusal: 'credentials' });
    expect(stateOf(b, 'settings/bridge.json')).toMatchObject({ state: 'refused', refusal: 'bridge-data' });
  }, 30_000);
});

describe('2 and 8. a swap from the project', () => {
  it('is a swap: no deadlock, both files move, both stay mapped, and stop returns', async () => {
    r = rig();
    const [a, b2] = [docId(1), docId(2)];
    r.docs.add(a, lines('text of a'));
    r.docs.add(b2, lines('text of b'));
    const b = r.make({ mapping: { 'a.md': a, 'b.md': b2 } });
    await b.start();
    await quiet(b);
    r.docs.notify({ kind: 'rename', docId: a, from: 'a.md', to: 'b.md' });
    r.docs.notify({ kind: 'rename', docId: b2, from: 'b.md', to: 'a.md' });
    await within(b.settled(), 8_000, 'the swap');
    await quiet(b);
    expect(r.read('a.md')).toBe(lines('text of b'));
    expect(r.read('b.md')).toBe(lines('text of a'));
    expect(stateOf(b, 'a.md')).toMatchObject({ docId: b2, state: 'in-sync' });
    expect(stateOf(b, 'b.md')).toMatchObject({ docId: a, state: 'in-sync' });
    r.docs.set(a, lines('a moved and edited'));
    await until(() => expect(r.read('b.md')).toBe(lines('a moved and edited')));
    const report = await within(b.stop(), 8_000, 'stop');
    expect(report.abandoned).toEqual([]);
    expect(fs.readdirSync(r.root).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  }, 30_000);

  it('stop has a deadline and says what it gave up on', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    let release!: () => void;
    let markReadStarted!: () => void;
    const stuck = new Promise<void>((res) => { release = res; });
    const readStarted = new Promise<void>((res) => { markReadStarted = res; });
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults), stopDeadlineMs: 300 });
    await b.start();
    await quiet(b);
    faults.before = async (op, file) => {
      if (op === 'readFile' && file.endsWith('a.md')) {
        markReadStarted();
        await stuck;
      }
    };
    try {
      r.docs.set(id, lines('changed'));
      await within(readStarted, 5_000, 'blocked read to start');
      const report = await within(b.stop(), 5_000, 'stop');
      expect(report.abandoned).toEqual(['a.md']);
    } finally {
      release();
    }
  }, 30_000);
});

describe('3. a rename from the project never replaces another file', () => {
  it('a target that will not read is not replaced', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults) });
    await b.start();
    await quiet(b);
    r.write('b.md', 'unrelated local work\n');
    faults.lock = { suffix: 'b.md', code: 'EBUSY' };
    r.docs.notify({ kind: 'rename', docId: id, from: 'a.md', to: 'b.md' });
    await until(() => expect(stateOf(b, 'b.md')?.state).toBe('rename-target-exists'));
    // While the lock lasts the bridge keeps looking again (it never settles), so the test waits a fixed time instead.
    await new Promise((res) => setTimeout(res, 500));
    expect(r.read('b.md')).toBe('unrelated local work\n');
    faults.lock = null;
    await quiet(b);
    expect(r.read('b.md')).toBe('unrelated local work\n');
    expect(r.read('a.md')).toBe(BASE);
  }, 30_000);

  it('a target created between the check and the move is not replaced', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults) });
    await b.start();
    await quiet(b);
    faults.muteWatch = true;
    let planted = false;
    faults.before = (op, file) => {
      if (!planted && ['rename', 'link'].includes(op) && file.endsWith('a.md')) { planted = true; fs.writeFileSync(r.file('b.md'), 'arrived just now\n'); }
    };
    r.docs.notify({ kind: 'rename', docId: id, from: 'a.md', to: 'b.md' });
    await until(() => expect(planted).toBe(true));
    await quiet(b);
    expect(r.read('b.md')).toBe('arrived just now\n');
    expect(r.read('a.md')).toBe(BASE);
    expect(stateOf(b, 'b.md')?.state).toBe('rename-target-exists');
  }, 30_000);
});

describe('4. large files and the side store', () => {
  const big = (mb: number) => Buffer.alloc(mb * 1024 * 1024, 0x61);

  it('a large local file is hashed by stream, never read whole or copied, and kept', async () => {
    r = rig();
    const [vid, pic] = [docId(1), docId(2)];
    r.docs.add(vid, BASE);
    r.docs.addVersioned(pic, sha('other'));
    r.write('movie.mp4', big(6));
    r.write('clip.mov', big(5));
    const faults: Faults = {};
    const fsp = faultyFs(faults);
    const b = r.make({ mapping: { 'movie.mp4': vid, 'clip.mov': pic }, fs: fsp });
    await b.start();
    await quiet(b);
    expect(fsp.reads.filter((x) => x.size > 4 * 1024 * 1024)).toEqual([]);
    expect(stateOf(b, 'movie.mp4')).toMatchObject({ state: 'dirty-local', preserved: { stored: false, size: 6 * 1024 * 1024, hash: sha(big(6)) } });
    expect(stateOf(b, 'clip.mov')).toMatchObject({ state: 'dirty-local', preserved: { stored: false } });
    const blobs = path.join(r.state, 'preserved');
    expect(fs.existsSync(blobs) ? fs.readdirSync(blobs) : []).toEqual([]);
    expect(fs.statSync(r.file('movie.mp4')).size).toBe(6 * 1024 * 1024);
  }, 30_000);

  it('the side store is bounded, says when it is full, and drops a preserved version once replaced', async () => {
    r = rig();
    const ids = [1, 2, 3].map(docId);
    for (const id of ids) r.docs.add(id, BASE);
    r.write('a.md', 'a'.repeat(3000));
    r.write('b.md', 'b'.repeat(3000));
    r.write('c.md', 'c'.repeat(3000));
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': ids[0]!, 'b.md': ids[1]!, 'c.md': ids[2]! }, sideStore: { maxBytes: 7000, maxCount: 10 }, fs: faultyFs(faults) });
    await b.start();
    const states = ['a.md', 'b.md', 'c.md'].map((p) => stateOf(b, p)!.state).sort();
    expect(states).toEqual(['dirty-local', 'dirty-local', 'side-store-full']);
    expect(r.read('c.md').length + r.read('a.md').length).toBe(6000);
    await quiet(b);
    const held = ['a.md', 'b.md', 'c.md'].find((p) => stateOf(b, p)!.state === 'dirty-local')!;
    const first = stateOf(b, held)!.preserved!.hash;
    // The record naming the new version is saved before the version it replaced is removed (a crash between leaves a
    // file no record names, never a record naming a removed file), and the snapshot shows the record as soon as it holds
    // the new version. The save is slowed here so that order shows on every run, as a busy disk shows it on some.
    faults.before = async (op, file) => { if (op === 'writeDurable' && file.endsWith('bridge.json')) await new Promise((res) => setTimeout(res, 300)); };
    fs.writeFileSync(r.file(held), 'x'.repeat(2000));
    await until(() => expect(stateOf(b, held)!.preserved!.hash).not.toBe(first));
    // the replaced version goes when that hold has finished: wait for the bridge's own work to end, not for a time
    await b.settled();
    expect(fs.existsSync(path.join(r.state, 'preserved', first))).toBe(false);
  }, 30_000);

  it('only a few files are read at once', async () => {
    r = rig();
    const mapping: Record<string, string> = {};
    for (let i = 1; i <= 12; i++) { const id = docId(i); r.docs.add(id, BASE); r.write(`f${i}.md`, BASE); mapping[`f${i}.md`] = id; }
    const faults: Faults = {};
    const fsp = faultyFs(faults);
    faults.before = async (op) => { if (op === 'readFile') await new Promise((res) => setTimeout(res, 20)); };
    const b = r.make({ mapping, fs: fsp, maxConcurrentReads: 3 });
    await b.start();
    expect(fsp.maxConcurrentReads()).toBeLessThanOrEqual(3);
    expect(b.snapshot().files.every((f) => f.state === 'in-sync')).toBe(true);
  }, 30_000);
});

describe('5. an unshared local file is never reported', () => {
  it('a versioned-only document over a differing local file is dirty local work, and nothing about it is reported', async () => {
    r = rig();
    const pic = docId(1);
    r.docs.addVersioned(pic, sha('the project\'s picture'));
    r.write('logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    const b = r.make({ mapping: { 'logo.png': pic } });
    await b.start();
    await quiet(b);
    expect(stateOf(b, 'logo.png')).toMatchObject({ state: 'dirty-local', choices: ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'] });
    expect(r.docs.artifacts).toEqual([]);
    await b.resolveLocal('logo.png', 'keep-mine-as-proposal');
    expect(r.docs.artifacts).toHaveLength(1);
  }, 30_000);
});

describe('6. deletes from the project', () => {
  it('a file changed between the read and the removal is kept', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults) });
    await b.start();
    await quiet(b);
    faults.muteWatch = true;
    let changed = false;
    faults.afterRead = (file) => { if (!changed && file.endsWith('a.md')) { changed = true; setTimeout(() => fs.writeFileSync(r.file('a.md'), 'edited at the last moment\n'), 0); } };
    faults.before = async (op, file) => { if (op === 'remove' && file.endsWith('a.md')) await new Promise((res) => setTimeout(res, 50)); };
    r.docs.notify({ kind: 'delete', docId: id, path: 'a.md' });
    await until(() => expect(changed).toBe(true));
    await quiet(b);
    expect(fs.existsSync(r.file('a.md'))).toBe(true);
    expect(r.read('a.md')).toBe('edited at the last moment\n');
  }, 30_000);

  it('a delete naming another document leaves the mapping alone', async () => {
    r = rig();
    const [a, other] = [docId(1), docId(9)];
    r.docs.add(a, BASE);
    const b = r.make({ mapping: { 'a.md': a } });
    await b.start();
    r.docs.notify({ kind: 'delete', docId: other, path: 'a.md' });
    await quiet(b);
    r.docs.set(a, lines('still bridged'));
    await until(() => expect(r.read('a.md')).toBe(lines('still bridged')));
  }, 30_000);
});

describe('7. a truncate-then-write editor', () => {
  it('a momentarily empty file is not submitted as an empty document', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const b = r.make({ mapping: { 'a.md': id }, timing: { emptySettleMs: 600 } });
    await b.start();
    await quiet(b);
    fs.writeFileSync(r.file('a.md'), '');
    setTimeout(() => fs.writeFileSync(r.file('a.md'), BASE.replace('two', 'TWO')), 250);
    await until(() => expect(r.docs.submitted.length).toBeGreaterThan(0));
    await quiet(b, 800);
    expect(r.docs.submitted.map((s) => s.text)).toEqual([BASE.replace('two', 'TWO')]);
  }, 30_000);

  it('a file that stays empty is submitted as empty', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const b = r.make({ mapping: { 'a.md': id }, timing: { emptySettleMs: 200 } });
    await b.start();
    await quiet(b);
    fs.writeFileSync(r.file('a.md'), '');
    await until(() => expect(r.docs.submitted.map((s) => s.text)).toEqual(['']));
  }, 30_000);
});

describe('9. a folder swapped for a junction during a write', () => {
  it('what was written outside is removed again and the escape reported', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    fs.mkdirSync(r.file('sub'));
    const outside = path.join(r.dir, 'outside');
    fs.mkdirSync(outside);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'sub/a.md': id }, fs: faultyFs(faults) });
    // The swap comes as the file is written into sub (the write itself, or since the second fix pass its temporary file).
    faults.before = (op, file) => {
      if (op === 'writeDurable' && path.basename(path.dirname(file)) === 'sub' && !fs.lstatSync(r.file('sub')).isSymbolicLink()) {
        fs.rmSync(r.file('sub'), { recursive: true });
        fs.symlinkSync(outside, r.file('sub'), 'junction');
      }
    };
    await b.start();
    await quiet(b);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(stateOf(b, 'sub/a.md')).toMatchObject({ state: 'refused', refusal: 'escapes-root' });
  }, 30_000);

  it('a folder the bridge creates is never passed through a link', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const outside = path.join(r.dir, 'outside');
    fs.mkdirSync(outside);
    const faults: Faults = {};
    let planted = false;
    faults.before = (op, file) => {
      if (!planted && op.startsWith('mkdir') && path.basename(file) === 'new') { planted = true; fs.symlinkSync(outside, r.file('new'), 'junction'); }
    };
    const b = r.make({ mapping: { 'new/deep/a.md': id }, fs: faultyFs(faults) });
    await b.start();
    await quiet(b);
    expect(planted).toBe(true);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(stateOf(b, 'new/deep/a.md')?.state).toBe('refused');
  }, 30_000);
});

describe('10. a crash before a fresh file was written', () => {
  it('the recorded intent is projected again on restart', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    fs.mkdirSync(r.state, { recursive: true });
    const record = { path: 'a.md', docId: id, diskHash: null, textHash: null, revision: null, epoch: null, format: null, origin: null, held: null, mapped: true, updatedAt: 0,
      pending: { diskHash: sha(BASE), textHash: sha(BASE), revision: 1, epoch: 1, format: { encoding: 'utf-8', newline: 'lf', finalNewline: true, indentation: { kind: 'none', width: null } }, at: 0 } };
    fs.writeFileSync(path.join(r.state, 'bridge.json'), JSON.stringify({ version: 1, root: fs.realpathSync.native(r.root), rootIdentity: null, records: [record] }));
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    expect(r.read('a.md')).toBe(BASE);
    expect(stateOf(b, 'a.md')?.state).toBe('in-sync');
  }, 30_000);
});

describe('11. a mapped file that is a symbolic link', () => {
  it('delete acts on the link, never on what it points to (a link emulated through the file-system port, so it runs everywhere)', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    r.write('real-a.md', BASE);
    r.write('a.md', BASE);
    const link = r.file('a.md'), target = fs.realpathSync.native(r.file('real-a.md'));
    const isLink = (file: string) => path.basename(file).toLowerCase() === 'a.md';
    const removed: string[] = [];
    const base = faultyFs({});
    const b = r.make({
      mapping: { 'a.md': id },
      fs: {
        ...base,
        lstat: async (file) => { const st = await base.lstat(file); return isLink(file) ? Object.assign(Object.create(Object.getPrototypeOf(st) as object) as typeof st, st, { isSymbolicLink: () => true, isFile: () => false }) : st; },
        realpath: async (file) => (isLink(file) ? target : base.realpath(file)),
        // Only what happens in the checkout counts (the bridge's own state folder is beside it).
        remove: async (file) => { if (file.startsWith(fs.realpathSync.native(r.root))) removed.push(path.basename(file)); return base.remove(file); },
        rename: async (from, to) => { if (from.startsWith(fs.realpathSync.native(r.root))) removed.push(`rename:${path.basename(from)}`); return base.rename(from, to); },
      },
    });
    await b.start();
    await quiet(b);
    r.docs.notify({ kind: 'delete', docId: id, path: 'a.md' });
    await until(() => expect(fs.existsSync(link)).toBe(false));
    expect(removed).toEqual(['a.md']);
    expect(r.read('real-a.md')).toBe(BASE);
  }, 30_000);

  it.skipIf(!LINKS)('delete and rename act on the link, never on what it points to', async () => {
    r = rig();
    const [a, c] = [docId(1), docId(2)];
    r.docs.add(a, BASE);
    r.docs.add(c, BASE);
    r.write('real-a.md', BASE);
    r.write('real-c.md', BASE);
    fs.symlinkSync(r.file('real-a.md'), r.file('a.md'), 'file');
    fs.symlinkSync(r.file('real-c.md'), r.file('c.md'), 'file');
    const b = r.make({ mapping: { 'a.md': a, 'c.md': c } });
    await b.start();
    await quiet(b);
    r.docs.notify({ kind: 'delete', docId: a, path: 'a.md' });
    await until(() => expect(fs.existsSync(r.file('a.md'))).toBe(false));
    expect(r.read('real-a.md')).toBe(BASE);
    r.docs.notify({ kind: 'rename', docId: c, from: 'c.md', to: 'c2.md' });
    await until(() => expect(fs.existsSync(r.file('c2.md'))).toBe(true));
    expect(r.read('real-c.md')).toBe(BASE);
    expect(() => fs.lstatSync(r.file('c.md'))).toThrow();
  }, 30_000);

  it.skipIf(!LINKS)('a mapped link that leads out of the root is refused', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, lines('payload'));
    const outside = path.join(r.dir, 'outside.md');
    fs.writeFileSync(outside, 'mine\n');
    fs.symlinkSync(outside, r.file('a.md'), 'file');
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    expect(stateOf(b, 'a.md')).toMatchObject({ state: 'refused', refusal: 'escapes-root' });
    expect(fs.readFileSync(outside, 'utf8')).toBe('mine\n');
  }, 30_000);
});
