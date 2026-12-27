import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { docId, faultyFs, jumpingClock, lines, quiet, rig, sha, stateOf, until, type Faults, type Rig } from './fixtures.js';

/**
 * The bridge under faults: a file another program holds, a read that comes back partial, a kill between installing a
 * projection and recording it, a full disk, a missed notification found after the clock jumps (sleep and resume), and
 * stop leaving no watcher, timer or subscription behind.
 */

let r: Rig;
afterEach(async () => { await r?.stopAll(); });

const BASE = lines('one', 'two', 'three');

describe('reading', () => {
  it('a locked file is retried, reported as locked, and taken once it is free', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults) });
    await b.start();
    await quiet(b);
    faults.lock = { suffix: 'a.md', code: 'EBUSY' };
    r.write('a.md', BASE.replace('two', 'TWO'));
    await until(() => expect(stateOf(b, 'a.md')).toMatchObject({ state: 'locked', detail: expect.stringContaining('EBUSY') }));
    expect(r.docs.submitted).toEqual([]);
    faults.lock = null;
    await until(() => expect(r.docs.submitted).toHaveLength(1));
    expect(r.docs.text(id)).toBe(BASE.replace('two', 'TWO'));
    await until(() => expect(stateOf(b, 'a.md')?.state).toBe('in-sync'));
  }, 30_000);

  it('a partial read is never taken as content: it is read again, or reported unstable', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults) });
    await b.start();
    await quiet(b);
    const saved = BASE.replace('three', 'a much longer third line');
    faults.partial = { suffix: 'a.md', times: 2 };
    r.write('a.md', saved);
    await until(() => expect(r.docs.submitted).toHaveLength(1));
    expect(r.docs.text(id)).toBe(saved);
    // Every read partial: the bridge gives up for now and says so; nothing reaches the document.
    faults.partial = { suffix: 'a.md', times: 1_000 };
    r.write('a.md', `${saved}more\n`);
    await until(() => expect(stateOf(b, 'a.md')?.state).toBe('unstable'));
    expect(r.docs.submitted).toHaveLength(1);
    expect(r.docs.text(id)).toBe(saved);
  }, 30_000);
});

describe('writing', () => {
  it('a kill between installing a file and recording it: the next start adopts it by hash, with nothing repeated or lost', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const first = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults) });
    await first.start();
    faults.killAfterWrite = { suffix: 'a.md', armed: false };
    const next = BASE.replace('one', 'ONE');
    r.docs.set(id, next);
    await until(() => expect(r.read('a.md')).toBe(next));
    await quiet(first);
    // The record on disk still names the old projection, with the new one as an intent.
    const stored = JSON.parse(fs.readFileSync(path.join(r.state, 'bridge.json'), 'utf8')) as { records: { path: string; diskHash: string; pending: { diskHash: string } | null }[] };
    expect(stored.records[0]).toMatchObject({ diskHash: sha(BASE), pending: { diskHash: sha(next) } });
    // The process dies here: nothing it held in memory survives.
    await first.stop();
    const second = r.make({ mapping: { 'a.md': id } });
    await second.start();
    expect(stateOf(second, 'a.md')).toMatchObject({ state: 'in-sync', diskHash: sha(next), revision: 2 });
    expect(r.docs.submitted).toEqual([]);
    expect(r.docs.proposals).toEqual([]);
    expect(r.read('a.md')).toBe(next);
    const after = JSON.parse(fs.readFileSync(path.join(r.state, 'bridge.json'), 'utf8')) as { records: { pending: unknown }[] };
    expect(after.records[0]!.pending).toBeNull();
    await quiet(second);
    expect(r.docs.submitted).toEqual([]);
  }, 30_000);

  it('a full disk leaves the file and the document as they were, and says so', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults) });
    await b.start();
    faults.writeError = { suffix: 'a.md', code: 'ENOSPC' };
    r.docs.set(id, BASE.replace('two', 'deux'));
    await until(() => expect(stateOf(b, 'a.md')).toMatchObject({ state: 'write-failed', detail: expect.stringContaining('ENOSPC') }));
    expect(r.read('a.md')).toBe(BASE);
    expect(r.docs.docs.get(id)!.revision).toBe(2);
    expect(r.docs.submitted).toEqual([]);
    expect(fs.readdirSync(r.root)).toEqual(['a.md']);
    // Space again: the next change is written.
    faults.writeError = null;
    r.docs.set(id, BASE.replace('two', 'zwei'));
    await until(() => expect(r.read('a.md')).toBe(BASE.replace('two', 'zwei')));
  }, 30_000);
});

describe('lifecycle', () => {
  it('stop closes the watcher, every timer and the subscription', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const fsp = faultyFs(faults);
    const clock = jumpingClock();
    const b = r.make({ mapping: { 'a.md': id }, fs: fsp, clock, timing: { tickMs: 50 } });
    await b.start();
    expect(fsp.openWatchers()).toBe(1);
    expect(r.docs.subscribers).toBe(1);
    // Work in flight when it stops: a save waiting out its debounce, and a projection.
    r.write('a.md', BASE.replace('one', '1'));
    r.docs.set(id, BASE.replace('three', '3'));
    await b.stop();
    expect(b.openHandles()).toEqual({ watchers: 0, timers: 0, subscribed: false });
    expect(fsp.openWatchers()).toBe(0);
    expect(clock.outstanding()).toBe(0);
    expect(r.docs.subscribers).toBe(0);
    expect(b.snapshot().status).toBe('stopped');
  }, 30_000);

  it('a missed notification is found by the rescan a jump in the clock triggers', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const faults: Faults = {};
    const clock = jumpingClock();
    const b = r.make({ mapping: { 'a.md': id }, fs: faultyFs(faults), clock, timing: { tickMs: 50, jumpMs: 1_000, rescanMs: 3_600_000 } });
    await b.start();
    await quiet(b);
    faults.muteWatch = true;
    r.write('a.md', BASE.replace('two', 'changed while asleep'));
    await quiet(b, 300);
    expect(r.docs.submitted).toEqual([]);
    clock.jump(10 * 60_000);
    await until(() => expect(r.docs.submitted).toHaveLength(1));
    expect(r.docs.text(id)).toBe(BASE.replace('two', 'changed while asleep'));
  }, 30_000);

  it('a rescan hashes only files whose size or modification time changed', async () => {
    r = rig();
    const ids = [1, 2, 3].map(docId);
    for (const id of ids) r.docs.add(id, BASE);
    let reads = 0;
    const faults: Faults = {};
    const base = faultyFs(faults);
    const b = r.make({ mapping: { 'a.md': ids[0]!, 'b.md': ids[1]!, 'c.md': ids[2]! }, fs: { ...base, readFile: async (f) => { if (!f.endsWith('.json')) reads++; return base.readFile(f); } } });
    await b.start();
    await quiet(b);
    reads = 0;
    await b.rescan();
    expect(reads).toBe(0);
  }, 30_000);
});
