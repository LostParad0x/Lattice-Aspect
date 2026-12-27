import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// No provider, termination or shell action is authorized in these synthetic storage tests.
vi.mock('node:child_process', () => ({ spawn: () => { throw Error('UNEXPECTED PROCESS'); }, spawnSync: () => { throw Error('UNEXPECTED PROCESS'); }, execFile: () => { throw Error('UNEXPECTED PROCESS'); }, execFileSync: () => { throw Error('UNEXPECTED PROCESS'); } }));
import { tmpDir } from './helpers.js';
import { record } from './dispatch-fixture.js';
import { emptyOrchestration, OrchestrationStore, writeDurable } from '../orchestration/store.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { EVENT_FRAME_BYTES, EVENT_JOURNAL_BYTES, EVENT_RETAIN_BYTES, decodeEventFrame, encodeEventFrame, encodedEventBytes, frameEvents } from '../orchestration/event-frames.js';
import type { ManagedAction, ManagedEvent, PendingRequest } from '../../shared/unified.js';

afterEach(() => vi.restoreAllMocks());
const event = (seq: number, text = 'text'): ManagedEvent => ({ seq, id: `event-${seq}`, sessionId: 's', actionId: 'a', generation: 'g', kind: 'text', observedAt: 'fixture', text });
const action = (i: number): ManagedAction => ({ id: `a${i}`, key: `k${i}`, digest: `d${i}`, sessionId: 's', kind: 'answer', delivery: 'acknowledged', createdAt: 'fixture', updatedAt: 'fixture', text: `exact ${i}` });
const patterns = { ascii: 'ordinary text ', cjk: '漢字資料', emoji: '😀🛠️', surrogate: '\ud83dX\udc00', path: 'C:\\Synthetic\\project\\deep\\Widget.tsx\n', quotes: '\\"\u0001\t\n', mixed: '漢\\"😀plain\n' };
async function shaped(store: OrchestrationStore, pattern: string, count = 100) {
  // the service's dependencies require its config (the components store lives in its data folder, 2026-11-25): the
  // store's own data folder
  const service = new ManagedSessions({ operations: store, config: { dataDir: path.dirname(store.dir) } } as any) as any;
  for (let i = 0; i < count; i++) service.event({ id: 's' }, { id: 'a' }, { kind: 'tool', text: pattern.repeat(8000).slice(0, 8000), detail: { aggregatedOutput: pattern.repeat(8000).slice(0, 7900), stdout: pattern.repeat(8000).slice(0, 7900) } });
  await service.flush(); clearTimeout(service.flushTimer);
  return store.state.managed.events;
}
// The suite's fixture folder is removed even on failure. Keep the exact synthetic bytes beside a full gate's log.
function journalFailure(store: OrchestrationStore, observed: Buffer, reason: string): never {
  const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex');
  let detail = `observed SHA-256 ${hash(observed)}`;
  try {
    detail += `, reread SHA-256 ${hash(fs.readFileSync(store.managedHistory.eventsFile))}`;
    const workerLog = process.env.AOS_TEST_WORKER_LOG;
    if (workerLog) {
      const file = path.dirname(workerLog) + '.managed-storage-' + hash(observed) + '.jsonl';
      if (!fs.existsSync(file)) fs.writeFileSync(file, observed, { flag: 'wx' });
      detail += `, synthetic journal ${file}`;
    }
  } catch (error) { detail += `, evidence error: ${(error as Error).message}`; }
  throw new Error(`${reason} (${detail})`);
}

function inspectFrames(store: OrchestrationStore, expected?: Buffer) {
  const bytes = fs.readFileSync(store.managedHistory.eventsFile);
  expect(bytes.length).toBeLessThanOrEqual(EVENT_JOURNAL_BYTES);
  if (expected && !bytes.equals(expected)) {
    const offset = bytes.findIndex((byte, i) => byte !== expected[i]);
    journalFailure(store, bytes, `Journal differs from the expected bytes at byte ${offset < 0 ? bytes.length : offset} (actual ${bytes.length}, expected ${expected.length})`);
  }
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(10, start);
    if (newline < start) journalFailure(store, bytes, 'Incomplete frame at byte ' + start);
    const frame = bytes.subarray(start, newline);
    try { decodeEventFrame(frame); } catch (error) {
      journalFailure(store, bytes, `Invalid published frame at bytes ${start}..${newline}, SHA-256 ${createHash('sha256').update(frame).digest('hex')}: ${(error as Error).message}`);
    }
    start = newline + 1;
  }
}

describe('round 2 byte contract and sustainable retained history', () => {
  it('R-L14: archived unknown requests page exactly without reviving authority or fencing on a bad cursor', () => {
    const store = new OrchestrationStore(tmpDir());
    const receipts: PendingRequest[] = Array.from({ length: 125 }, (_, i) => ({ id: `r${i}`, sessionId: 's', actionId: 'a', nativeId: `n${i}`, nativeTurnId: 't', itemId: 'i', generation: 'g', argsDigest: 'd', policyVersion: 1, binding: 'b', expiresAt: 'expired', kind: 'approval', title: 'Saved uncertainty', detail: `receipt ${i}`, scope: 'fixture', questions: [], decisions: [], state: 'unknown', createdAt: 'fixture' }));
    store.managedHistory.archiveRequests(receipts);
    expect(() => store.managedHistory.requestHistory('s', Number.MAX_SAFE_INTEGER)).toThrow(/cursor/); expect(store.readOnly).toBe(false);
    expect(() => store.managedHistory.requestHistory('s', 1)).toThrow(/boundary/); expect(store.readOnly).toBe(false);
    const reads = vi.spyOn(store.managedHistory, 'readBlob'), collected: PendingRequest[] = []; let cursor: number | undefined;
    do { const page = store.managedHistory.requestHistory('s', cursor); expect(page.requests.length).toBeLessThanOrEqual(50); collected.unshift(...page.requests); cursor = page.hasEarlier ? page.before : 0; } while (cursor);
    expect(collected).toEqual(receipts); expect(reads).toHaveBeenCalledTimes(4); expect(store.state.managed.requests).toEqual([]);
  });
  it('R-L18: a settled approval-heavy ledger drains during one admission and preserves exact archived retries', async () => {
    const store = new OrchestrationStore(tmpDir()); store.mutate(s => { s.managed.actions = Array.from({ length: 900 }, (_, i) => action(i)); });
    await store.prepareAdmission(); expect(store.state.managed.actions.length).toBeLessThan(200); expect(store.managedHistory.action('k0')).toEqual(action(0));
    expect(new OrchestrationStore(path.dirname(store.dir)).managedHistory.action('k0')).toEqual(action(0));
  }, 30_000);
  it('R-L19d: missing archived payload reports its identity and immediately fences every execution route', () => {
    const store = new OrchestrationStore(tmpDir()); store.managedHistory.archive(action(55));
    const projection = JSON.parse(fs.readFileSync(path.join(store.managedHistory.dir, 'actions', createHash('sha256').update('k55').digest('hex') + '.json'), 'utf8'));
    fs.unlinkSync(path.join(store.managedHistory.dir, 'payloads', projection.payloadRef + '.json'));
    expect(() => store.managedHistory.action('k55')).toThrow(/Required history payload.*missing/); expect(store.readOnly).toBe(true); expect(() => store.assertExecutionAvailable()).toThrow(/matching data copy/);
  });
  it('R-L19: an incomplete request archive tail is preserved separately without fencing complete authoritative records', () => {
    const store = new OrchestrationStore(tmpDir());
    fs.mkdirSync(store.managedHistory.dir, { recursive: true }); fs.writeFileSync(path.join(store.managedHistory.dir, 'requests.jsonl'), '{"id":"partial');
    expect(store.managedHistory.requestHistory('s').requests).toEqual([]); expect(store.readOnly).toBe(false);
    const preserved = fs.readdirSync(store.managedHistory.dir).find(name => name.startsWith('requests.jsonl.partial-')); expect(preserved).toBeDefined(); expect(fs.readFileSync(path.join(store.managedHistory.dir, preserved!), 'utf8')).toBe('{"id":"partial'); expect(() => store.assertExecutionAvailable()).not.toThrow();
  });
  it('R-L19a: maintenance counts transient bytes, removes only old owned artifacts and retains forensic tails', async () => {
    const data = tmpDir(), root = path.join(data, 'orchestration/managed-history'); fs.mkdirSync(path.join(root, 'payloads'), { recursive: true });
    const old = path.join(root, 'payloads', 'a'.repeat(64) + '.json.tmp-123-abcdef12'), fresh = path.join(root, 'events.jsonl.compacting-12345678-1234-1234-1234-123456789abc'), partial = path.join(root, 'events.jsonl.partial-fixture');
    for (const file of [old, fresh, partial]) fs.writeFileSync(file, 'synthetic'); fs.utimesSync(old, new Date(0), new Date(0));
    const store = new OrchestrationStore(data);
    await store.managedHistory.capacity.start(); expect(store.managedHistory.capacity.snapshot().bytes).toBe(27); await store.managedHistory.cleanAbandoned(); expect(fs.existsSync(old)).toBe(false); expect(fs.existsSync(fresh)).toBe(true); expect(fs.existsSync(partial)).toBe(true); expect(store.managedHistory.capacity.snapshot().bytes).toBe(18);
  });
  it.each(Object.entries(patterns))('%s: actual sanitizer flush, migration, both compaction paths and two restarts agree', async (_name, pattern) => {
    const dir = tmpDir(), store = new OrchestrationStore(dir);
    const events = (await shaped(store, pattern)).slice(); expect(events).toHaveLength(100); inspectFrames(store);
    const committed = fs.readFileSync(store.managedHistory.eventsFile);
    const compacting = store.managedHistory.compactIncrementally();
    // The first replacement frame has been written and the compactor has yielded. Readers still see the old generation.
    inspectFrames(store, committed);
    store.appendManagedEvents(events.map((e, i) => ({ ...e, seq: 101 + i, id: `tail-${i}` })));
    await compacting; inspectFrames(store); store.save();
    const once = new OrchestrationStore(dir); expect(once.readOnly, once.readOnlyReason).toBe(false); expect(once.state.managed.nextSeq).toBe(201);
    once.managedHistory.compact(); inspectFrames(once);
    const twice = new OrchestrationStore(dir);
    if (twice.readOnly) {
      inspectFrames(once);
      journalFailure(once, fs.readFileSync(once.managedHistory.eventsFile), 'Published frames parse, but the restart refused them: ' + twice.readOnlyReason);
    }
    expect(twice.readOnly, twice.readOnlyReason).toBe(false); expect(twice.state.managed.events).toEqual(once.state.managed.events);
    const migration = tmpDir(), old = emptyOrchestration(); old.schemaVersion = 3; old.managed.events = events; old.managed.nextSeq = 101;
    fs.mkdirSync(path.join(migration, 'orchestration'), { recursive: true }); fs.writeFileSync(path.join(migration, 'orchestration/state.json'), JSON.stringify(old));
    const migrated = new OrchestrationStore(migration); expect(migrated.readOnly, migrated.readOnlyReason).toBe(false); migrated.save();
    const expected = Buffer.from([...frameEvents(events, 101)].join(''));
    inspectFrames(migrated, expected);
    const recovered = new OrchestrationStore(migration);
    expect(recovered.readOnly, recovered.readOnlyReason).toBe(false);
    expect(recovered.state.managed.events).toEqual(events);
  });
  it('a reader scheduled during a short migration write sees the complete fsynced frame', async () => {
    const dir = tmpDir(), legacy = emptyOrchestration();
    legacy.schemaVersion = 3;
    legacy.managed.events = [event(1, patterns.mixed.repeat(20_000))];
    legacy.managed.nextSeq = 2;
    const folder = path.join(dir, 'orchestration');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'state.json'), JSON.stringify(legacy));
    const file = path.join(folder, 'managed-history', 'events.jsonl');
    const expected = Buffer.from([...frameEvents(legacy.managed.events, 2)].join(''));
    const write = fs.writeSync.bind(fs);
    let scheduled: Promise<Buffer> | undefined, writes = 0;
    const short = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: Buffer, offset: number, length: number, position: number) => {
      if (!Buffer.isBuffer(data) || typeof position !== 'number') return write(fd, data, offset, length, position);
      const count = write(fd, data, offset, Math.min(length, 65521), position);
      writes++;
      if (!scheduled) scheduled = new Promise(resolve => setImmediate(() => resolve(fs.readFileSync(file))));
      return count;
    }) as typeof fs.writeSync);
    let migrated: OrchestrationStore;
    try { migrated = new OrchestrationStore(dir); } finally { short.mockRestore(); }
    expect(migrated.readOnly, migrated.readOnlyReason).toBe(false);
    expect(writes).toBeGreaterThan(1);
    expect((await scheduled)?.equals(expected)).toBe(true);
    inspectFrames(migrated, expected);
    const next = new OrchestrationStore(dir);
    expect(next.readOnly, next.readOnlyReason).toBe(false);
    expect(next.state.managed.events).toEqual(legacy.managed.events);
  });
  it('admits an exact-byte event and refuses one extra byte before changing durable history', () => {
    const base = event(1, ''), overhead = Buffer.byteLength(encodeEventFrame({ events: [base], nextSeq: 2 }));
    const exact = { ...base, text: 'x'.repeat(EVENT_FRAME_BYTES - overhead) };
    expect(Buffer.byteLength([...frameEvents([exact], 2)].join(''))).toBe(EVENT_FRAME_BYTES);
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.appendManagedEvents([exact]); const before = fs.readFileSync(store.managedHistory.eventsFile);
    expect(() => store.managedHistory.append([{ ...exact, seq: 2, text: exact.text + 'x' }], 3)).toThrow(/serialized journal byte limit/);
    expect(fs.readFileSync(store.managedHistory.eventsFile).equals(before)).toBe(true);
  });
  it('retains whichever count or serialized bytes fits first, with cursor gaps and sustained reloadability', async () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.save();
    const dense = '漢字\\"😀'.repeat(7000);
    for (let seq = 1; seq <= 4000; seq += 100) {
      store.appendManagedEvents(Array.from({ length: 100 }, (_, i) => event(seq + i, dense)));
      inspectFrames(store);
      expect(store.managedHistory.events.reduce((n, e) => n + encodedEventBytes(e) + 1, 0)).toBeLessThanOrEqual(EVENT_RETAIN_BYTES);
    }
    await store.managedHistory.compactIncrementally(); store.save();
    const restart = new OrchestrationStore(dir); expect(restart.readOnly).toBe(false); expect(restart.state.managed.nextSeq).toBe(4001);
    expect(restart.state.managed.events.length).toBeLessThan(3000); expect(restart.state.managed.cursors?.s?.trimmedThrough).toBeGreaterThan(0);
  }, 60_000);
  it('outbox manifests use immutable references, retain rollback identity and reload exact evidence', () => {
    const store = new OrchestrationStore(tmpDir()), files = Array.from({ length: 2000 }, (_, i) => ({ path: `fixture-${i}`, status: ' M', hash: 'a'.repeat(64) }));
    const d = record('heavy', 'pending-approval', { refs: { root: 'fixture', observedAt: 'fixture', files, baseline: { root: 'fixture', observedAt: 'fixture', files } } });
    store.mutate(s => s.dispatches.push(d)); expect(fs.statSync(store.file).size).toBeLessThan(5000); expect(fs.readFileSync(store.file, 'utf8')).not.toContain('fixture-1999');
    vi.spyOn(store, 'save').mockImplementationOnce(() => { throw Error('write failure'); });
    expect(() => store.mutate(s => { s.dispatches[0]!.refs = { ...d.refs!, files: [] }; })).toThrow('write failure'); expect(d.refs?.files).toBe(files);
    expect(new OrchestrationStore(path.dirname(store.dir)).state.dispatches[0]).toEqual(d);
  });
  it('R-L19: pressure compaction uses counted temporary space without making an uncounted full-journal backup', async () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.save();
    store.appendManagedEvents([event(1, 'first')]); await store.managedHistory.capacity.start();
    const before = store.managedHistory.capacity.snapshot().bytes;
    store.managedHistory.compact(); store.appendManagedEvents([event(2, 'second')]); store.managedHistory.compact();
    expect(fs.existsSync(store.managedHistory.eventsFile + '.bak')).toBe(false);
    expect(fs.readdirSync(store.managedHistory.dir).some(name => name.includes('.compacting-'))).toBe(false);
    expect(store.managedHistory.capacity.snapshot().bytes).toBe(before);
    expect(new OrchestrationStore(dir).state.managed.events.map(e => e.text)).toEqual(['first', 'second']);
  });
  it('reclaims only old unreferenced blobs and preserves current, backup, archive and during-mark writes', async () => {
    const store = new OrchestrationStore(tmpDir()); store.mutate(s => s.managed.actions.push(action(1))); store.mutate(s => s.managed.actions = [action(2)]);
    store.managedHistory.archive(action(3)); const orphan = store.managedHistory.blob({ discarded: true });
    const dir = path.join(store.managedHistory.dir, 'payloads'); for (const file of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, file), 1, 1);
    const roots = [store.file, `${store.file}.bak`, ...fs.readdirSync(path.join(store.managedHistory.dir, 'actions')).map(f => path.join(store.managedHistory.dir, 'actions', f))];
    const work = store.managedHistory.reclaim(roots, store.managedHistory.project(store.state.managed));
    const inFlight = store.managedHistory.blob({ justWritten: true }); fs.utimesSync(path.join(dir, `${inFlight}.json`), 1, 1);
    expect(await work).toMatchObject({ removed: 1 }); expect(fs.existsSync(path.join(dir, `${orphan}.json`))).toBe(false); expect(fs.existsSync(path.join(dir, `${inFlight}.json`))).toBe(true);
    expect(new OrchestrationStore(path.dirname(store.dir)).state.managed.actions[0]?.id).toBe('a2'); expect(store.managedHistory.action('k3')?.text).toBe('exact 3');
  });
  it('drains a settled approval-heavy backlog proportionally before admission, preserving retry lookup', async () => {
    const store = new OrchestrationStore(tmpDir()); store.mutate(s => { s.managed.actions = Array.from({ length: 2050 }, (_, i) => action(i)); });
    let yielded = false; setImmediate(() => { yielded = true; }); await store.prepareAdmission();
    expect(yielded).toBe(true); expect(store.state.managed.actions.length).toBeLessThan(200); expect(store.managedHistory.action('k0')).toEqual(action(0));
  }, 60_000);
  it('cleans failed durable temporary writes and fences obsolete backups or missing snapshots with history', () => {
    const dir = tmpDir(), file = path.join(dir, 'test.json'); vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw Error('full disk'); });
    expect(() => writeDurable(file, '{}')).toThrow('full disk'); expect(fs.readdirSync(dir)).toEqual([]); vi.restoreAllMocks();
    const store = new OrchestrationStore(dir); store.mutate(s => s.managed.actions.push(action(1))); const old = emptyOrchestration(); old.schemaVersion = 3;
    fs.writeFileSync(`${store.file}.bak`, JSON.stringify(old)); fs.writeFileSync(store.file, '{broken');
    expect(new OrchestrationStore(dir).readOnlyReason).toMatch(/obsolete/);
    fs.rmSync(store.file); fs.rmSync(`${store.file}.bak`); expect(new OrchestrationStore(dir).readOnlyReason).toMatch(/snapshots are missing/);
  });
});
