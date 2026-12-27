import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskBridge } from '../bridge.js';
import type { FileStats, FsPort } from '../ports.js';
import { FAST, LF, ME, docId, faultyFs, lines, rig, sha, stateOf, until, type Faults, type Rig } from './fixtures.js';

/**
 * The 4B third fix pass (2026-11-22): the third review's sequences, one or more tests per item, each run against the code
 * at a584fc98 and seen to fail there before the fix (4B.md, "Fix pass 3", lists each symptom). No test waits a fixed time
 * for a result: each waits for a condition, for `settled()`, or for the bridge's own work to end.
 */

let r: Rig;
afterEach(async () => { await r?.stopAll(); });

const BASE = lines('one', 'two', 'three');
const PRIVATE = 'my private unshared text\n';
const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms))]);
const never = (): Promise<void> => new Promise<void>(() => undefined);
const injected = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
const temps = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));
const preservedCount = (rg: Rig): number => { const d = path.join(rg.state, 'preserved'); return fs.existsSync(d) ? fs.readdirSync(d).length : 0; };
const sent = (rg: Rig) => ({ submitted: rg.docs.submitted.length, proposals: rg.docs.proposals.length, artifacts: rg.docs.artifacts.length });
const NOTHING_SENT = { submitted: 0, proposals: 0, artifacts: 0 };

interface Inner { store: { ops: Map<string, unknown>; records: Map<string, { diskHash: string | null }> }; debounce: Map<string, unknown> }
const inner = (b: DiskBridge): Inner => b as unknown as Inner;

function writeRecord(rg: Rig, records: unknown[], ops: unknown[] = []): void {
  fs.mkdirSync(rg.state, { recursive: true });
  fs.writeFileSync(path.join(rg.state, 'bridge.json'), JSON.stringify({ version: 1, root: fs.realpathSync.native(rg.root), rootIdentity: null, records, ops }));
}
const savedRecord = (rg: Rig, p: string) => (JSON.parse(fs.readFileSync(path.join(rg.state, 'bridge.json'), 'utf8')) as { records: { path: string; diskHash: string | null }[] }).records.find((x) => x.path === p);

/** A volume that reports file id 0 for every file (some network and FAT volumes do). */
function zeroIds(base: FsPort): FsPort {
  const zero = (st: FileStats): FileStats => Object.assign(Object.create(Object.getPrototypeOf(st) as object) as FileStats, st, { ino: 0 });
  return { ...base, lstat: async (f) => zero(await base.lstat(f)), stat: async (f) => zero(await base.stat(f)), identify: async (f) => ({ ...(await base.identify!(f)), ino: '0' }) };
}

/** Every file in the folder has one name: a hard link left by a cut-short move would show as a link count of two. */
function oneNameEach(dir: string): void {
  for (const n of fs.readdirSync(dir)) {
    const st = fs.statSync(path.join(dir, n));
    if (st.isFile()) expect(st.nlink, n).toBe(1);
  }
}

describe('the one rule is enforced in one place', () => {
  it('the three calls that send content are made only inside send, through the port it alone holds', () => {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bridge.ts'), 'utf8');
    for (const call of ['submitExternalChange(', 'submitProposal(', 'reportArtifact(']) {
      const at = src.split('\n').filter((l) => l.includes(call) && !l.trimStart().startsWith('*') && !l.trimStart().startsWith('//'));
      expect(at, call).toHaveLength(1);
      expect(at[0], call).toContain('this.outbound.');
    }
    // `outbound` is used by `send` and assigned in the constructor, nowhere else.
    expect(src.match(/this\.outbound\b/g)).toHaveLength(4);
    expect(src).toContain('private async send(');
  });

  it('a record whose witness was carried from another path, or made for another document, lets nothing out', async () => {
    r = rig();
    const [a, other] = [docId(1), docId(2)];
    r.docs.add(a, BASE);
    // Both records claim the bridge projected BASE here, but the witness names another path, or another document.
    writeRecord(r, [
      { path: 'b.md', docId: a, diskHash: sha(BASE), textHash: sha(BASE), revision: 1, epoch: 1, format: LF, origin: 'project', held: null, mapped: true, updatedAt: 0, pending: null, projected: { path: 'a.md', docId: a, diskHash: sha(BASE) } },
      { path: 'c.md', docId: a, diskHash: sha(BASE), textHash: sha(BASE), revision: 1, epoch: 1, format: LF, origin: 'project', held: null, mapped: true, updatedAt: 0, pending: null, projected: { path: 'c.md', docId: other, diskHash: sha(BASE) } },
    ]);
    r.write('b.md', BASE.replace('two', 'mine b'));
    r.write('c.md', BASE.replace('two', 'mine c'));
    const b = r.make({ mapping: { 'b.md': a, 'c.md': a } });
    await b.start();
    await b.settled();
    expect(sent(r)).toEqual(NOTHING_SENT);
    expect(stateOf(b, 'b.md')?.state).toBe('dirty-local');
  }, 30_000);
});

describe('1. a stop during a rename onto the person\'s own file sends nothing after the restart', () => {
  it('the project renames a to b while a is gone and b is the person\'s; a stop during the projection of b; the restart sends nothing', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    const faults: Faults = {};
    const first = r.make({ mapping: { 'a.md': A }, fs: faultyFs(faults), stopDeadlineMs: 300 });
    await first.start();
    await first.settled();
    // The bridge does not see these two changes before the rename arrives.
    faults.muteWatch = true;
    fs.rmSync(r.file('a.md'));
    r.write('b.md', PRIVATE);
    let reached = false;
    faults.before = async (op, file) => { if (!reached && op === 'readFile' && path.basename(file) === 'b.md') { reached = true; await never(); } };
    r.docs.notify({ kind: 'rename', docId: A, from: 'a.md', to: 'b.md' });
    await until(() => expect(reached).toBe(true));
    await first.stop();
    const savedB = savedRecord(r, 'b.md')?.diskHash ?? null;
    const second = r.make({ mapping: { 'b.md': A } });
    await second.start();
    await second.settled();
    expect(sent(r)).toEqual(NOTHING_SENT);
    expect(r.read('b.md')).toBe(PRIVATE);
    expect(stateOf(second, 'b.md')?.state).toBe('dirty-local');
    // The record at b had been saved without a's hash, in the same write that moved it.
    expect(savedB).toBeNull();
  }, 30_000);
});

describe('2. start, resume, pause and stop are serialised and idempotent', () => {
  it('two resumes at once start the bridge once, and stop leaves nothing open', async () => {
    r = rig();
    fs.rmSync(r.root, { recursive: true });
    const A = docId(1);
    r.docs.add(A, BASE);
    const fsp = faultyFs({});
    const b = r.make({ mapping: { 'a.md': A }, fs: fsp });
    expect((await b.start()).pause?.reason).toBe('root-missing');
    fs.mkdirSync(r.root);
    await Promise.all([b.resume(), b.resume()]);
    expect(b.snapshot().status).toBe('running');
    expect(r.docs.subscribers).toBe(1);
    expect(fsp.openWatchers()).toBe(1);
    await Promise.all([b.stop(), b.stop()]);
    expect(r.docs.subscribers).toBe(0);
    expect(fsp.openWatchers()).toBe(0);
  }, 30_000);

  it('two starts at once are one start; a pause called after a resume wins; a stop called during a start opens nothing', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    const fsp = faultyFs({});
    const b = r.make({ mapping: { 'a.md': A }, fs: fsp });
    const [s1, s2] = await Promise.all([b.start(), b.start()]);
    expect([s1.status, s2.status]).toEqual(['running', 'running']);
    expect(r.docs.subscribers).toBe(1);
    expect(fsp.openWatchers()).toBe(1);
    b.pause();
    const resumed = b.resume();
    b.pause();
    await resumed;
    expect(b.snapshot().status).toBe('paused');
    expect(r.docs.subscribers).toBe(0);
    expect(fsp.openWatchers()).toBe(0);
    await b.stop();
    const c = r.make({ mapping: { 'a.md': A }, fs: fsp });
    const starting = c.start();
    const stopping = c.stop();
    await starting;
    await stopping;
    expect(c.snapshot().status).toBe('stopped');
    expect(r.docs.subscribers).toBe(0);
    expect(fsp.openWatchers()).toBe(0);
  }, 30_000);
});

describe('3. every move goes through the recorded steps', () => {
  it('a rename stopped between the hard link and removing the old name is completed at the next start: one name, one record', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    const faults: Faults = {};
    const first = r.make({ mapping: { 'a.md': A }, fs: faultyFs(faults), stopDeadlineMs: 300 });
    await first.start();
    await first.settled();
    let reached = false;
    faults.before = async (op, file) => { if (!reached && op === 'remove' && path.basename(file) === 'a.md') { reached = true; await never(); } };
    r.docs.notify({ kind: 'rename', docId: A, from: 'a.md', to: 'b.md' });
    await until(() => expect(reached).toBe(true));
    expect(fs.existsSync(r.file('a.md')) && fs.existsSync(r.file('b.md'))).toBe(true);
    await first.stop();
    const second = r.make({ mapping: { 'b.md': A } });
    const snap = await second.start();
    await second.settled();
    expect(fs.readdirSync(r.root)).toEqual(['b.md']);
    expect(r.read('b.md')).toBe(BASE);
    oneNameEach(r.root);
    expect(snap.extraLocal).toEqual([]);
    expect(stateOf(second, 'a.md')).toBeUndefined();
    expect(stateOf(second, 'b.md')).toMatchObject({ docId: A, state: 'in-sync' });
    expect(sent(r)).toEqual(NOTHING_SENT);
    // And the moved file is bridged again at its new name: a later change of the document reaches it.
    r.docs.set(A, lines('changed after the restart'));
    await until(() => expect(r.read('b.md')).toBe(lines('changed after the restart')));
  }, 30_000);

  it('the large-file move to the side name, stopped between its link and removing the old name, is undone at the next start', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    const big = Buffer.alloc(5 * 1024 * 1024, 0x61);
    r.write('big.md', big);
    const faults: Faults = {};
    const first = r.make({ mapping: { 'big.md': A }, fs: faultyFs(faults), stopDeadlineMs: 300 });
    await first.start();
    await first.settled();
    expect(stateOf(first, 'big.md')?.state).toBe('dirty-local');
    let reached = false;
    faults.before = async (op, file) => { if (!reached && op === 'remove' && path.basename(file) === 'big.md') { reached = true; await never(); } };
    void first.resolveLocal('big.md', 'take-project-keep-side-file').catch(() => undefined);
    await until(() => expect(reached).toBe(true));
    expect(fs.readdirSync(r.root).filter((n) => !n.endsWith('.tmp'))).toHaveLength(2);
    await first.stop();
    const second = r.make({ mapping: { 'big.md': A } });
    await second.start();
    await second.settled();
    expect(fs.readdirSync(r.root)).toEqual(['big.md']);
    oneNameEach(r.root);
    expect(fs.statSync(r.file('big.md')).size).toBe(big.length);
    expect(stateOf(second, 'big.md')?.state).toBe('dirty-local');
    expect(sent(r)).toEqual(NOTHING_SENT);
  }, 30_000);
});

describe('4. kept versions survive a bridge started on another folder with the same state folder', () => {
  it('the kept version is not deleted: it is listed with the folder it came from until the person discards it', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    r.write('a.md', 'mine a\n');
    const first = r.make({ mapping: { 'a.md': A } });
    await first.start();
    await first.settled();
    expect(stateOf(first, 'a.md')?.state).toBe('dirty-local');
    expect(preservedCount(r)).toBe(1);
    await first.stop();
    const oldRoot = fs.realpathSync.native(r.root);
    fs.rmSync(r.root, { recursive: true });
    const root2 = path.join(r.dir, 'checkout2');
    fs.mkdirSync(root2);
    const make2 = () => { const b = new DiskBridge({ root: root2, stateDir: r.state, documents: r.docs, actor: ME, timing: FAST, mapping: { 'a.md': A } }); r.bridges.push(b); return b; };
    const second = make2();
    await second.start();
    await second.settled();
    expect(preservedCount(r)).toBe(1);
    const listed = [{ hash: sha('mine a\n'), size: 7, root: oldRoot, path: 'a.md', at: expect.any(Number) as number }];
    expect(second.snapshot().unclaimed).toEqual(listed);
    expect(second.snapshot().notice).toMatchObject({ kind: 'records-from-another-folder' });
    const aside = second.snapshot().notice!.setAside!;
    expect(fs.existsSync(path.join(r.state, aside))).toBe(true);
    // Still listed after another restart: the list is kept in the record.
    await second.stop();
    const third = make2();
    await third.start();
    await third.settled();
    expect(third.snapshot().unclaimed).toEqual(listed);
    expect(await third.discardUnclaimed(sha('mine a\n'))).toBe(true);
    expect(preservedCount(r)).toBe(0);
    expect(third.snapshot().unclaimed).toEqual([]);
  }, 30_000);
});

describe('5. an unknown file id is never taken for the same file', () => {
  it('a ring cut after its first step and recovered where every file id is 0 removes nothing', async () => {
    r = rig();
    const [a, b2] = [docId(1), docId(2)];
    r.docs.add(a, lines('text of a'));
    r.docs.add(b2, lines('text of b'));
    const faults: Faults = {};
    // The volume reports file id 0 for every file, for both runs.
    const first = r.make({ mapping: { 'a.md': a, 'b.md': b2 }, fs: zeroIds(faultyFs(faults)), stopDeadlineMs: 300 });
    await first.start();
    await first.settled();
    let links = 0, reached = false;
    faults.before = async (op) => { if (op === 'link' && ++links === 2) { reached = true; await never(); } };
    r.docs.notify({ kind: 'rename', docId: a, from: 'a.md', to: 'b.md' });
    r.docs.notify({ kind: 'rename', docId: b2, from: 'b.md', to: 'a.md' });
    await until(() => expect(reached).toBe(true));
    await first.stop();
    const second = r.make({ mapping: { 'a.md': b2, 'b.md': a }, fs: zeroIds(faultyFs({})) });
    await second.start();
    await second.settled();
    expect(r.read('a.md')).toBe(lines('text of a'));
    expect(r.read('b.md')).toBe(lines('text of b'));
    expect(temps(r.root)).toEqual([]);
    expect(sent(r)).toEqual(NOTHING_SENT);
  }, 30_000);

  it('two names for one file whose identity cannot be told are both kept and listed, never one deleted', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    const faults: Faults = {};
    const first = r.make({ mapping: { 'a.md': A }, fs: zeroIds(faultyFs(faults)), stopDeadlineMs: 300 });
    await first.start();
    await first.settled();
    let reached = false;
    faults.before = async (op, file) => { if (!reached && op === 'remove' && path.basename(file) === 'a.md') { reached = true; await never(); } };
    r.docs.notify({ kind: 'rename', docId: A, from: 'a.md', to: 'b.md' });
    await until(() => expect(reached).toBe(true));
    await first.stop();
    const second = r.make({ mapping: { 'b.md': A }, fs: zeroIds(faultyFs({})) });
    const snap = await second.start();
    await second.settled();
    expect(r.read('a.md')).toBe(BASE);
    expect(r.read('b.md')).toBe(BASE);
    expect(snap.extraLocal).toEqual(expect.arrayContaining(['a.md', 'b.md']));
    expect(sent(r)).toEqual(NOTHING_SENT);
  }, 30_000);
});

describe('6. an operation\'s entry does not leak when the baseline or the record cannot be written', () => {
  it('under a full disk every peer edit leaves no entry behind', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': A }, fs: faultyFs(faults) });
    await b.start();
    await b.settled();
    faults.before = (op, file) => { if (op === 'writeDurable' && file.includes(`${path.sep}blobs${path.sep}`)) throw injected('ENOSPC'); };
    for (let i = 0; i < 3; i++) {
      r.docs.set(A, lines(`edit ${i}`));
      await b.settled();
    }
    expect(inner(b).store.ops.size).toBe(0);
    expect(r.read('a.md')).toBe(BASE);
  }, 30_000);
});

describe('7. pause and stop wake whoever waits for the bridge to settle', () => {
  for (const how of ['pause', 'stop'] as const) {
    it(`${how} with a notification still waiting lets settled() resolve`, async () => {
      r = rig();
      const A = docId(1);
      r.docs.add(A, BASE);
      // The file is already the project's, so the start writes nothing and leaves no notification of its own waiting.
      r.write('a.md', BASE);
      const b = r.make({ mapping: { 'a.md': A }, timing: { ...FAST, debounceMs: 60_000 } });
      await b.start();
      await b.settled();
      r.write('a.md', 'changed\n');
      await until(() => expect(inner(b).debounce.size).toBeGreaterThan(0));
      const waiting = b.settled();
      if (how === 'pause') b.pause();
      else await b.stop();
      await within(waiting, 3_000, 'settled');
    }, 30_000);
  }
});

describe('8. a record or an intent that cannot be read is set aside, and the bridge starts', () => {
  it('a corrupt bridge.json is kept aside; the bridge runs, says so, and treats every file as the person\'s own until attached', async () => {
    r = rig();
    const [a, b2] = [docId(1), docId(2)];
    r.docs.add(a, BASE);
    r.docs.add(b2, BASE);
    fs.mkdirSync(r.state, { recursive: true });
    fs.writeFileSync(path.join(r.state, 'bridge.json'), '{ "version": 1, "records": [ broken');
    r.write('a.md', BASE);
    r.write('b.md', PRIVATE);
    const b = r.make({ mapping: { 'a.md': a, 'b.md': b2 } });
    const snap = await within(b.start(), 10_000, 'start');
    await b.settled();
    expect(snap.status).toBe('running');
    expect(snap.notice).toMatchObject({ kind: 'records-unreadable', detail: expect.stringContaining('nothing was changed on disk') });
    expect(fs.readFileSync(path.join(r.state, snap.notice!.setAside!), 'utf8')).toBe('{ "version": 1, "records": [ broken');
    expect(stateOf(b, 'a.md')?.state).toBe('in-sync');
    expect(stateOf(b, 'b.md')?.state).toBe('dirty-local');
    expect(sent(r)).toEqual(NOTHING_SENT);
    expect(r.read('b.md')).toBe(PRIVATE);
  }, 30_000);

  it('an intent missing its steps does not stop the start', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    writeRecord(r, [], [{ id: 'x', kind: 'del', at: 0 }]);
    r.write('a.md', BASE);
    const b = r.make({ mapping: { 'a.md': A } });
    const snap = await within(b.start(), 10_000, 'start');
    await b.settled();
    expect(snap.status).toBe('running');
    expect(snap.notice?.kind).toBe('records-unreadable');
    expect(stateOf(b, 'a.md')?.state).toBe('in-sync');
  }, 30_000);
});

describe('9. one bridge per state folder', () => {
  it('a second bridge on the same state folder is refused with a code, and starts once the first has stopped', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    const first = r.make({ mapping: { 'a.md': A } });
    await first.start();
    const second = r.make({ mapping: { 'a.md': A } });
    await expect(second.start()).rejects.toMatchObject({ code: 'BRIDGE_STATE_IN_USE' });
    expect(r.docs.subscribers).toBe(1);
    await first.stop();
    expect((await second.start()).status).toBe('running');
  }, 30_000);

  it('a lock left by a process that is gone is taken over; one from another computer is not', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    fs.mkdirSync(r.state, { recursive: true });
    const lock = path.join(r.state, 'bridge.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, host: os.hostname(), token: 'gone', at: 0 }));
    const b = r.make({ mapping: { 'a.md': A } });
    expect((await b.start()).status).toBe('running');
    await b.stop();
    expect(fs.existsSync(lock)).toBe(false);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: 'another-computer', token: 'theirs', at: 0 }));
    const c = r.make({ mapping: { 'a.md': A } });
    await expect(c.start()).rejects.toMatchObject({ code: 'BRIDGE_STATE_IN_USE' });
    expect(fs.existsSync(lock)).toBe(true);
  }, 30_000);
});

describe('10. a read-only file is held once, not retried on every edit', () => {
  it('the projection sees the attribute, says so, and does not try the rename; clearing it lets the next change through', async () => {
    r = rig();
    const A = docId(1);
    r.docs.add(A, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': A }, fs: faultyFs(faults) });
    await b.start();
    await b.settled();
    fs.chmodSync(r.file('a.md'), 0o444);
    try {
      let renames = 0;
      faults.before = (op, _file, args) => { if (op === 'rename' && String(args[1]).endsWith('a.md')) renames++; };
      r.docs.set(A, lines('changed in the project'));
      await until(() => expect(stateOf(b, 'a.md')?.state).toBe('read-only'));
      r.docs.set(A, lines('changed again'));
      await b.settled();
      expect(stateOf(b, 'a.md')).toMatchObject({ state: 'read-only', detail: expect.stringContaining('read-only on this PC') });
      expect(renames).toBe(0);
      expect(r.read('a.md')).toBe(BASE);
    } finally { fs.chmodSync(r.file('a.md'), 0o644); }
    await b.rescan();
    await until(() => expect(r.read('a.md')).toBe(lines('changed again')));
    expect(stateOf(b, 'a.md')?.state).toBe('in-sync');
  }, 30_000);
});
