import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import { engineLaunch } from '../../supervisor.js';
import type { EngineRegistrar, OpHandler } from '../../engine/host.js';
import { ENGINE_SERVICES } from '../../engine/services.js';
import { LOCAL_CALLER } from '../blobs.js';
import { STORE_SCHEMA_VERSION } from '../database.js';
import { rootFromArgv, storeService, openStores } from '../engine-service.js';
import { SqliteLogStore } from '../log-store.js';
import { blobFile, markerFile, projectPaths } from '../paths.js';
import { ProjectStore, type ProjectStoreOptions } from '../project-store.js';

/**
 * The project store around the log (package 1C): path-safe ids, the data marker, read-only when newer, the outbox and
 * inbox with leases and the four durability facts across a restart, the document update log, the engine service and its
 * ops, and crash safety by a real kill of a process that is committing (A19, A28).
 *
 * Processes: one test starts one child (the crash test). Cap for this file: 1 process; it has a 15 s limit, ends itself
 * after 20 s whatever happens, and afterEach kills it by pid if it is still there.
 */

const PID = `sp_${'34'.repeat(16)}`;
const hex = (s: string) => createHash('sha256').update(s).digest('hex');
const enc = (s: string) => new TextEncoder().encode(s);
const L = { local: LOCAL_CALLER } as const;

let root: string;
let open: ProjectStore[] = [];
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-store-')); open = []; });
afterEach(() => { for (const s of open) s.close(); fs.rmSync(root, { recursive: true, force: true }); });

async function store(o: ProjectStoreOptions = {}, id = PID): Promise<ProjectStore> {
  const s = await ProjectStore.open(root, id, { blobs: { minFreeBytes: 0 }, ...o });
  open.push(s);
  return s;
}
function closeAll(): void { for (const s of open) s.close(); open = []; }

describe('ids and paths', () => {
  it('refuses a project id that is not path-safe before any folder is made', async () => {
    for (const bad of ['../escape', `sp_${'a'.repeat(31)}`, `SP_${'a'.repeat(32)}`, `sp_${'A'.repeat(32)}`, `sp_${'a'.repeat(32)}/..`, `sp_${'a'.repeat(32)}\\x`, '', 'con', 'C:\\Windows', `sp_${'a'.repeat(33)}`]) {
      await expect(ProjectStore.open(root, bad)).rejects.toMatchObject({ code: 'bad-id' });
      expect(() => SqliteLogStore.open(root, bad)).toThrow(expect.objectContaining({ code: 'bad-id' }));
    }
    await expect(ProjectStore.open(root, null as unknown as string)).rejects.toMatchObject({ code: 'bad-id' });
    await expect(ProjectStore.open('relative/folder', PID)).rejects.toMatchObject({ code: 'bad-root' });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('refuses Windows names a peer could send: reserved device names, trailing dots and spaces, alternate data streams, case variants', async () => {
    const hex = 'a'.repeat(32);
    for (const bad of ['CON', 'NUL', 'COM1', 'LPT1', 'con', `sp_${hex}.`, `sp_${hex} `, `sp_${hex}:stream`, `sp_${hex}::$DATA`, `sp_${hex.toUpperCase()}`, `Sp_${hex}`, `sp_${hex.slice(0, 31)}A`]) {
      await expect(ProjectStore.open(root, bad)).rejects.toMatchObject({ code: 'bad-id' });
    }
    // a project id has one spelling only (lower-case hex), so two ids can never name one folder on a case-folding disk
    expect(fs.readdirSync(root)).toEqual([]);
    const paths = projectPaths(root, PID);
    const hash = 'b'.repeat(64);
    expect(blobFile(paths, hash)).toBe(path.join(paths.blobs, 'bb', hash));
    for (const bad of ['B'.repeat(64), 'CON', `${'b'.repeat(64)}:x`, `${'b'.repeat(63)}.`, `${'b'.repeat(64)} `, '../'.repeat(21) + 'b']) {
      expect(() => blobFile(paths, bad)).toThrow(expect.objectContaining({ code: 'bad-id' }));
    }
  });

  it('keeps each project in its own folder under the root', async () => {
    const s = await store();
    expect(s.status().path).toBe(path.join(root, 'projects', PID, 'project.sqlite'));
    expect(projectPaths(root, PID).blobs).toBe(path.join(root, 'projects', PID, 'blobs'));
  });
});

describe('the data marker and read-only when newer', () => {
  it('writes the marker when the first store is created and never rewrites it', async () => {
    await store();
    const first = JSON.parse(fs.readFileSync(markerFile(root), 'utf8'));
    expect(first).toMatchObject({ store: 'collab', version: 1, minReader: 1, ignoredByOlder: true });
    closeAll();
    await store({}, `sp_${'56'.repeat(16)}`);
    expect(JSON.parse(fs.readFileSync(markerFile(root), 'utf8'))).toEqual(first);
  });

  it('opens a database with a newer user_version read-only: readable, never written, never migrated down', async () => {
    const s = await store();
    s.log.commit({ outcome: { commandKey: 'dev/c1', commandHash: hex('dev/c1'), basisSeq: 0, outcome: { status: 'rejected', commandKey: 'dev/c1', code: 'exists', detail: 'x' } }, event: null });
    s.queues.enqueue({ id: 'o1', kind: 'command', body: enc('draft') });
    closeAll();
    const file = projectPaths(root, PID).db;
    const raw = new DatabaseSync(file);
    raw.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION + 5}`);
    raw.close();
    const before = fs.readFileSync(file);
    const ro = await store();
    expect(ro.readOnly).toBe(true);
    expect(ro.reconciled).toBeNull();
    expect(ro.status()).toMatchObject({ readOnly: true, schemaVersion: STORE_SCHEMA_VERSION + 5, codeVersion: STORE_SCHEMA_VERSION, pendingOutbox: 1 });
    expect(ro.status().readOnlyReason).toMatch(/newer Lattice Aspect/);
    expect(ro.log.readOutcome('dev/c1')).toMatchObject({ basisSeq: 0 });
    expect(() => ro.log.commit({ outcome: { commandKey: 'dev/c2', commandHash: hex('dev/c2'), basisSeq: 0, outcome: { status: 'rejected', commandKey: 'dev/c2', code: 'exists', detail: 'x' } }, event: null })).toThrow(expect.objectContaining({ code: 'read-only' }));
    expect(() => ro.queues.enqueue({ kind: 'command', body: enc('x') })).toThrow(expect.objectContaining({ code: 'read-only' }));
    expect(() => ro.docs.append({ docId: 'd', epoch: 0, projectSeq: 0, author: { personId: 'p', deviceId: 'd' }, bytes: enc('u') })).toThrow(expect.objectContaining({ code: 'read-only' }));
    await expect(ro.blobs.put(enc('x'), { length: 1, hash: hex('x') }, L)).rejects.toMatchObject({ code: 'read-only' });
    closeAll();
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    const check = new DatabaseSync(file, { readOnly: true });
    expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(STORE_SCHEMA_VERSION + 5);
    check.close();
  });

  it('a marker that needs a newer reader makes existing stores read-only and creates no new one', async () => {
    await store();
    closeAll();
    fs.writeFileSync(markerFile(root), JSON.stringify({ store: 'collab', version: 2, minReader: 2, ignoredByOlder: true, writtenAt: '2026-11-22T00:00:00.000Z' }));
    const ro = await store();
    expect(ro.readOnly).toBe(true);
    expect(ro.status().readOnlyReason).toMatch(/newer Lattice Aspect/);
    const other = `sp_${'78'.repeat(16)}`;
    await expect(ProjectStore.open(root, other)).rejects.toMatchObject({ code: 'read-only' });
    expect(fs.existsSync(path.join(root, 'projects', other))).toBe(false);
  });

  it('a database copied in under another project id is only read', async () => {
    await store();
    closeAll();
    const other = `sp_${'9a'.repeat(16)}`;
    fs.mkdirSync(path.join(root, 'projects', other), { recursive: true });
    fs.copyFileSync(projectPaths(root, PID).db, projectPaths(root, other).db);
    const s = await store({}, other);
    expect(s.readOnly).toBe(true);
    expect(s.status().readOnlyReason).toMatch(/another shared project/);
  });
});

describe('outbox, inbox and durability', () => {
  it('saves composed work, leases it to one sender at a time, retries a crashed sender\'s rows, and keeps the four durability facts across restarts', async () => {
    let now = 10_000;
    const o = { now: () => now, queues: { retryBaseMs: 1000 } };
    let s = await store(o);
    const item = s.queues.enqueue({ id: 'cmd1', commandKey: 'dev/cmd1', kind: 'command', body: enc('{"type":"task.create"}') });
    expect(item).toMatchObject({ state: 'pending', attempts: 0 });
    // a second save of the same command (a double click, a retry after a crash) keeps one row
    expect(s.queues.enqueue({ id: 'other', commandKey: 'dev/cmd1', kind: 'command', body: enc('x') }).id).toBe('cmd1');
    expect(s.queues.durability('cmd1')).toEqual({ savedOnDevice: true, pendingSync: true, acceptedByHost: false, acceptedSeq: null, replicatedTo: [], rejected: false, detail: null });
    const [claim] = s.queues.claimOutbox({ leaseMs: 5000, limit: 10 });
    expect(claim).toMatchObject({ id: 'cmd1', attempts: 1 });
    expect(s.queues.claimOutbox({ leaseMs: 5000, limit: 10 })).toEqual([]);
    // the sender crashes holding the lease: after a restart and the lease's expiry the row is claimed again
    closeAll();
    now += 6000;
    s = await store(o);
    const [again] = s.queues.claimOutbox({ leaseMs: 5000, limit: 10 });
    expect(again).toMatchObject({ id: 'cmd1', attempts: 2 });
    expect(() => s.queues.markSent('cmd1', claim!.lease)).toThrow(expect.objectContaining({ code: 'lease-lost' }));
    s.queues.markSent('cmd1', again!.lease);
    closeAll();
    s = await store(o);
    expect(s.queues.outboxItem('cmd1')?.state).toBe('sent');
    expect(s.queues.durability('cmd1')?.pendingSync).toBe(true);
    // a reconnect with no answer: sent again (the host answers a retry from its stored outcome)
    expect(s.queues.requeueSent()).toBe(1);
    const [third] = s.queues.claimOutbox({ leaseMs: 5000, limit: 10 });
    s.queues.markSent('cmd1', third!.lease);
    s.queues.markAccepted('cmd1', 7);
    s.queues.acknowledgeStandby('standby-a', 1, 5);
    expect(s.queues.durability('cmd1')).toMatchObject({ pendingSync: false, acceptedByHost: true, acceptedSeq: 7, replicatedTo: [] });
    s.queues.acknowledgeStandby('standby-a', 6, 9);
    s.queues.acknowledgeStandby('standby-b', 7, 7);
    closeAll();
    s = await store(o);
    expect(s.queues.durability('cmd1')).toEqual({ savedOnDevice: true, pendingSync: false, acceptedByHost: true, acceptedSeq: 7, replicatedTo: ['standby-a', 'standby-b'], rejected: false, detail: null });
    expect(s.queues.replicatedThrough('standby-a')).toBe(9);
    expect(s.queues.replicatedThrough('standby-b')).toBe(0);
    expect(s.queues.pendingOutboxCount()).toBe(0);
    expect(s.queues.dropOutbox('cmd1')).toBe(false);
  });

  it('keeps a rejected command as a draft, never retried by itself, until its author drops it', async () => {
    const s = await store();
    s.queues.enqueue({ id: 'd1', kind: 'command', body: enc('x') });
    const [c] = s.queues.claimOutbox({ leaseMs: 1000, limit: 1 });
    s.queues.markSent('d1', c!.lease);
    s.queues.markRejected('d1', 'Someone changed it first.');
    expect(s.queues.durability('d1')).toMatchObject({ rejected: true, pendingSync: false, acceptedByHost: false, detail: 'Someone changed it first.' });
    expect(s.queues.requeueSent()).toBe(0);
    expect(s.queues.claimOutbox({ leaseMs: 1000, limit: 10 })).toEqual([]);
    expect(s.queues.outbox(10, ['rejected']).map((r) => r.id)).toEqual(['d1']);
    expect(s.queues.dropOutbox('d1')).toBe(true);
    expect(s.queues.outboxItem('d1')).toBeNull();
  });

  it('is bounded: a full outbox or inbox refuses a new row, an oversize body is refused, old accepted rows are forgotten', async () => {
    const s = await store({ queues: { outboxRows: 2, inboxRows: 2, bodyBytes: 100, acceptedKept: 1 } });
    s.queues.enqueue({ id: 'a', kind: 'k', body: enc('1') });
    s.queues.enqueue({ id: 'b', kind: 'k', body: enc('2') });
    expect(() => s.queues.enqueue({ id: 'c', kind: 'k', body: enc('3') })).toThrow(expect.objectContaining({ code: 'outbox-full' }));
    expect(() => s.queues.enqueue({ id: 'big', kind: 'k', body: new Uint8Array(101) })).toThrow(expect.objectContaining({ code: 'too-large' }));
    s.queues.markAccepted('a', 1);
    s.queues.enqueue({ id: 'c', kind: 'k', body: enc('3') });
    s.queues.markAccepted('b', 2);
    expect(s.queues.outboxItem('a')).toBeNull();
    expect(s.queues.outboxItem('b')?.state).toBe('accepted');
    expect(s.queues.receive({ id: 'e1', seq: 1, source: 'host', body: enc('e') })).toBe(true);
    expect(s.queues.receive({ id: 'e2', seq: 2, source: 'host', body: enc('e') })).toBe(true);
    expect(() => s.queues.receive({ id: 'e3', seq: 3, source: 'host', body: enc('e') })).toThrow(expect.objectContaining({ code: 'inbox-full' }));
  });

  it('saves received events before applying them, recognises duplicate deliveries, and retries an unfinished apply after a restart (A28)', async () => {
    let now = 0;
    let s = await store({ now: () => now });
    expect(s.queues.receive({ id: 'h/3', seq: 3, source: 'host', body: enc('three') })).toBe(true);
    expect(s.queues.receive({ id: 'h/2', seq: 2, source: 'host', body: enc('two') })).toBe(true);
    expect(s.queues.receive({ id: 'h/2', seq: 2, source: 'host', body: enc('two') })).toBe(false);
    const claimed = s.queues.claimInbox({ leaseMs: 1000, limit: 10 });
    expect(claimed.map((c) => c.seq)).toEqual([2, 3]);
    s.queues.settleInbox('h/2', claimed[0]!.lease, 'applied');
    closeAll();
    now += 2000;
    s = await store({ now: () => now });
    const retried = s.queues.claimInbox({ leaseMs: 1000, limit: 10 });
    expect(retried.map((c) => [c.id, c.attempts])).toEqual([['h/3', 2]]);
    expect(new TextDecoder().decode(retried[0]!.body)).toBe('three');
    s.queues.settleInbox('h/3', retried[0]!.lease, 'applied');
    expect(s.queues.pruneInbox(3)).toBe(2);
    expect(s.queues.inboxItem('h/3')).toBeNull();
  });

  it('6. failed inbox rows end kept for review, do not hold the queue full, are bounded, and can be discarded', async () => {
    const s = await store({ queues: { inboxRows: 2, inboxFailedKept: 1 } });
    for (const id of ['f1', 'f2']) {
      s.queues.receive({ id, seq: id === 'f1' ? 1 : 2, source: 'host', body: enc('e') });
      const [c] = s.queues.claimInbox({ leaseMs: 1000, limit: 1 });
      s.queues.settleInbox(c!.id, c!.lease, 'failed', 'could not apply');
    }
    // before the fix the two failed rows held the inbox full forever
    expect(s.queues.receive({ id: 'p3', seq: 3, source: 'host', body: enc('e') })).toBe(true);
    expect(s.queues.receive({ id: 'p4', seq: 4, source: 'host', body: enc('e') })).toBe(true);
    expect(() => s.queues.receive({ id: 'p5', seq: 5, source: 'host', body: enc('e') })).toThrow(expect.objectContaining({ code: 'inbox-full' }));
    // only the newest failed row is kept, with its reason
    expect(s.queues.inboxItem('f1')).toBeNull();
    expect(s.queues.inboxItem('f2')).toMatchObject({ state: 'failed', detail: 'could not apply' });
    expect(s.queues.discardInbox('p3')).toBe(false);
    expect(s.queues.discardInbox('f2')).toBe(true);
    expect(s.queues.inboxItem('f2')).toBeNull();
  });

  it('7. the number of standby devices is bounded, and a forgotten one makes room', async () => {
    const s = await store({ queues: { standbyDevices: 2 } });
    s.queues.acknowledgeStandby('sb-1', 1, 1);
    s.queues.acknowledgeStandby('sb-2', 1, 1);
    expect(() => s.queues.acknowledgeStandby('sb-3', 1, 1)).toThrow(expect.objectContaining({ code: 'too-many-standbys' }));
    // a device already tracked can still acknowledge more
    s.queues.acknowledgeStandby('sb-2', 2, 5);
    expect(s.queues.replicatedThrough('sb-2')).toBe(5);
    expect(s.queues.forgetStandby('sb-1')).toBe(true);
    s.queues.acknowledgeStandby('sb-3', 1, 1);
    expect(s.queues.standbysHolding(1)).toEqual(['sb-2', 'sb-3']);
  });

  it('merges standby ranges and reports how far a standby holds every event', async () => {
    const s = await store();
    s.queues.acknowledgeStandby('sb', 1, 3);
    s.queues.acknowledgeStandby('sb', 5, 6);
    expect(s.queues.replicatedThrough('sb')).toBe(3);
    expect(s.queues.standbysHolding(4)).toEqual([]);
    s.queues.acknowledgeStandby('sb', 4, 4);
    expect(s.queues.standbyRanges('sb')).toEqual([{ from: 1, to: 6 }]);
    expect(s.queues.replicatedThrough('sb')).toBe(6);
    expect(() => s.queues.acknowledgeStandby('sb', 0, 2)).toThrow(expect.objectContaining({ code: 'bad-index' }));
  });
});

describe('the document update log', () => {
  it('appends opaque updates with their accepted author and sequence, and compacts them into a snapshot in one step', async () => {
    let s = await store();
    const alice = { personId: 'pid1_alice', deviceId: 'dev-a' }, agent = { personId: 'pid1_alice', deviceId: 'dev-a', agentId: 'dev-a:writer' };
    const u1 = s.docs.append({ docId: 'doc:readme', epoch: 1, projectSeq: 10, author: alice, bytes: Uint8Array.of(1, 2, 3) });
    const b1 = s.docs.append({ docId: 'doc:other', epoch: 1, projectSeq: 11, author: alice, bytes: Uint8Array.of(9) });
    const u2 = s.docs.append({ docId: 'doc:readme', epoch: 1, projectSeq: 12, author: agent, bytes: Uint8Array.of(4) });
    const u3 = s.docs.append({ docId: 'doc:readme', epoch: 1, projectSeq: 13, author: alice, bytes: Uint8Array.of(5, 0, 255) });
    expect(u1 < b1 && b1 < u2 && u2 < u3).toBe(true);
    expect(s.docs.load('doc:readme', 1).updates.map((u) => [u.projectSeq, [...u.bytes], u.author])).toEqual([[10, [1, 2, 3], alice], [12, [4], agent], [13, [5, 0, 255], alice]]);
    expect(s.docs.compact('doc:readme', 1, { throughId: u2, snapshot: Uint8Array.of(7, 7), stateVector: Uint8Array.of(1) })).toEqual({ dropped: 2 });
    closeAll();
    s = await store();
    const loaded = s.docs.load('doc:readme', 1);
    expect(loaded.checkpoint).toMatchObject({ throughId: u2, projectSeq: 12 });
    expect([...loaded.checkpoint!.snapshot]).toEqual([7, 7]);
    expect([...loaded.checkpoint!.stateVector!]).toEqual([1]);
    expect(loaded.updates.map((u) => u.id)).toEqual([u3]);
    expect(s.docs.load('doc:other', 1).updates.map((u) => u.id)).toEqual([b1]);
    // never backwards, never past what is stored
    expect(() => s.docs.compact('doc:readme', 1, { throughId: u1, snapshot: Uint8Array.of(0) })).toThrow(expect.objectContaining({ code: 'bad-index' }));
    expect(() => s.docs.compact('doc:readme', 1, { throughId: u3 + 100, snapshot: Uint8Array.of(0) })).toThrow(expect.objectContaining({ code: 'bad-index' }));
    expect(() => s.docs.append({ docId: 'doc:readme', epoch: 1, projectSeq: 14, author: alice, bytes: new Uint8Array(s.docs.limits.updateBytes + 1) })).toThrow(expect.objectContaining({ code: 'too-large' }));
    s.docs.append({ docId: 'doc:readme', epoch: 2, projectSeq: 20, author: alice, bytes: Uint8Array.of(1) });
    expect(s.docs.dropEpochsBefore('doc:readme', 2)).toBe(2);
    expect(s.docs.load('doc:readme', 1)).toEqual({ checkpoint: null, updates: [] });
    expect(s.docs.load('doc:readme', 2).updates).toHaveLength(1);
  });
});

describe('the engine service', () => {
  function registrar() {
    const handlers = new Map<CollabOp, OpHandler<CollabOp>>();
    const engine: EngineRegistrar = { handle: (op, fn) => { handlers.set(op, fn as unknown as OpHandler<CollabOp>); }, emit: () => undefined };
    const call = async <O extends CollabOp>(op: O, body: CollabBody<O>): Promise<CollabResult<O>> => (await handlers.get(op)!(body as never, { signal: new AbortController().signal, deadline: Date.now() + 5000 })) as CollabResult<O>;
    return { engine, call };
  }

  it('is registered in the engine and opens, reports and closes project stores', async () => {
    expect(ENGINE_SERVICES.map((make) => make().name)).toContain('store');
    const svc = storeService({ root, store: { blobs: { minFreeBytes: 0 } } });
    const { engine, call } = registrar();
    svc.register!(engine);
    await svc.start!(new AbortController().signal);
    const status = await call('store.open', { projectId: PID });
    expect(status).toMatchObject({ projectId: PID, path: path.join(root, 'projects', PID, 'project.sqlite'), schemaVersion: STORE_SCHEMA_VERSION, codeVersion: STORE_SCHEMA_VERSION, readOnly: false, eventCount: 0, lastSeq: 0, blobCount: 0, blobBytes: 0, pendingOutbox: 0 });
    openStores().get(PID)!.queues.enqueue({ kind: 'command', body: enc('x') });
    expect(await call('store.status', {})).toMatchObject({ root, marker: 'current', stores: [{ projectId: PID, pendingOutbox: 1 }] });
    expect(await call('store.open', { projectId: PID })).toMatchObject({ pendingOutbox: 1 });
    await expect(call('store.open', { projectId: '../x' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await call('store.close', { projectId: PID })).toEqual({ closed: true });
    expect(await call('store.close', { projectId: PID })).toEqual({ closed: false });
    expect((await call('store.status', {})).stores).toEqual([]);
    await call('store.open', { projectId: PID });
    await svc.stop!('done', new AbortController().signal);
    expect(openStores().size).toBe(0);
    expect(svc.stores.size).toBe(0);
  });

  it('without a data folder it starts, says so and opens nothing', async () => {
    const svc = storeService({ argv: ['node', 'main.js'] });
    const { engine, call } = registrar();
    svc.register!(engine);
    expect(await call('store.status', {})).toEqual({ root: null, marker: 'absent', stores: [] });
    const refused = await call('store.open', { projectId: PID }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(CollabIpcError);
    expect(refused).toMatchObject({ code: 'NOT_READY' });
    expect(rootFromArgv(['node', 'x', `--data-dir=${root}`])).toBe(path.join(root, 'collab'));
    expect(rootFromArgv(['node', 'x', '--data-dir', root])).toBe(path.join(root, 'collab'));
    expect(rootFromArgv(['node', 'x', '--data-dir=relative'])).toBeNull();
  });
});

describe('crash safety by a real kill (A19, A28)', () => {
  let child: ChildProcess | undefined;
  afterEach(() => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) { try { process.kill(child.pid); } catch { /* already gone */ } }
    child = undefined;
  });

  it('every event a killed writer committed is there with its outcome, and no torn event exists', async () => {
    const entry = fileURLToPath(new URL('./crash-child.ts', import.meta.url));
    const launch = engineLaunch({ entry, entryArgs: [root, PID] });
    const proc = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child = proc;
    let reported = 0;
    const rejectedKeys: string[] = [];
    let err = '';
    proc.stderr!.on('data', (d: Buffer) => { err += d.toString(); });
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the child did not commit in time: ${err.slice(-500)}`)), 10_000);
      let buffer = '';
      proc.stdout!.on('data', (d: Buffer) => {
        buffer += d.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          if (line.startsWith('c ')) reported = Math.max(reported, Number(line.slice(2)));
          else if (line.startsWith('r ')) rejectedKeys.push(line.slice(2));
        }
        // kill it while it is busy committing, well into the run
        if (reported >= 150) { clearTimeout(timer); proc.kill('SIGKILL'); resolve(); }
      });
      proc.once('exit', () => { clearTimeout(timer); if (reported < 150) reject(new Error(`the child exited early: ${err.slice(-500)}`)); });
    });
    await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('the child did not exit after the kill')), 5000))]);
    expect(proc.exitCode === 0).toBe(false);

    const s = SqliteLogStore.open(root, PID);
    try {
      const events = s.readEvents(0, 100_000);
      expect(events.length).toBeGreaterThanOrEqual(reported);
      expect(events.map((e) => e.seq)).toEqual(Array.from({ length: events.length }, (_, i) => i + 1));
      for (const e of events) {
        expect(e.hash).toBe(hex(`e${e.seq}`));
        expect((e.payload as { s: number; filler: string }).filler).toHaveLength(48 * 1024);
        expect(s.readOutcome(e.commandKey!)).toMatchObject({ outcome: { status: 'accepted', seq: e.seq } });
      }
      for (const key of rejectedKeys) expect(s.readOutcome(key)).toMatchObject({ outcome: { status: 'rejected' } });
      // every outcome is either a rejection or the outcome of an event that is there: none without its event, none extra
      const db = s.database.db;
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM outcomes WHERE status = 'accepted'").get() as { n: number }).n)).toBe(events.length);
      expect((db.prepare('SELECT COUNT(*) AS n FROM outcomes o LEFT JOIN events e ON e.seq = o.seq WHERE o.status = \'accepted\' AND e.seq IS NULL').get() as { n: number }).n).toBe(0);
      expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
      // and the log goes on from where it stopped
      expect(s.lastSeq()).toBe(events.length);
    } finally { s.close(); }
  }, 15_000);
});
